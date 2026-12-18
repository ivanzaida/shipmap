import type { Server } from 'node:http';
import request from 'supertest';
import {
  PASSWORD,
  TEST_DATABASE_URL,
  startHarness,
  testConfig,
  type Harness,
  type Session,
} from './test-support/integration-harness';

const describeIntegration = TEST_DATABASE_URL ? describe : describe.skip;

const PUBLIC_URL = 'https://shipmap.example.test';

interface AddResult {
  activationToken?: string;
  emailQueued: boolean;
}

/** Two organizations: the attacker's own and the victim's. */
async function twoOrganizations(harness: Harness, tag: string) {
  await harness.createUser(`mallory-${tag}@example.test`, 'Mallory');
  await harness.createUser(`victim-owner-${tag}@example.test`, 'Victor');
  const mallory = await harness.login(`mallory-${tag}@example.test`);
  const victimOwner = await harness.login(`victim-owner-${tag}@example.test`);
  const create = async (session: Session, slug: string) =>
    (
      (await harness.as(session).post('/v1/organizations', { slug, name: slug }).expect(201))
        .body as { id: string }
    ).id;
  return {
    mallory,
    victimOwner,
    malloryOrg: await create(mallory, `mallory-${tag}`),
    victimOrg: await create(victimOwner, `victim-${tag}`),
  };
}

const addMember = (
  harness: Harness,
  session: Session,
  orgId: string,
  email: string,
  role: string,
) => harness.as(session).post(`/v1/organizations/${orgId}/members`, { email, role });

/** ADR 0022: an account joins another organization only with a proven mailbox. */
describeIntegration('Proven mailbox before sharing an account (email off)', () => {
  let harness: Harness;
  let server: Server;

  beforeAll(async () => {
    harness = await startHarness(testConfig());
    server = harness.server;
  });
  afterAll(async () => harness?.close());

  it('stops the invitation takeover: an account activated with a disclosed token cannot be added elsewhere', async () => {
    const { mallory, victimOwner, malloryOrg, victimOrg } = await twoOrganizations(harness, 'a');
    // Email is off, so the token comes back to whoever added the address.
    const added = (
      await addMember(harness, mallory, malloryOrg, 'cto@victim.example', 'viewer').expect(201)
    ).body as AddResult;
    expect(added.activationToken).toBeDefined();
    await request(server)
      .post('/v1/auth/activate')
      .send({ activationToken: added.activationToken, password: PASSWORD })
      .expect(204);

    // The victim's organization later invites the real person: refused,
    // instead of handing Mallory's account an admin role there.
    const refused = await addMember(harness, victimOwner, victimOrg, 'cto@victim.example', 'admin');
    expect(refused.status).toBe(409);
    expect((refused.body as { code: string }).code).toBe('account_unverified');
    const members = (
      await harness.as(victimOwner).get(`/v1/organizations/${victimOrg}/members`).expect(200)
    ).body as { items: { email: string }[] };
    expect(members.items.map((member) => member.email)).not.toContain('cto@victim.example');
  });

  it('refuses a pending account whose token was shown to whoever added it', async () => {
    const { mallory, victimOwner, malloryOrg, victimOrg } = await twoOrganizations(harness, 'b');
    await addMember(harness, mallory, malloryOrg, 'cfo@victim.example', 'viewer').expect(201);
    const refused = await addMember(harness, victimOwner, victimOrg, 'cfo@victim.example', 'owner');
    expect(refused.status).toBe(409);
    expect((refused.body as { code: string }).code).toBe('account_unverified');
  });

  it('lets an instance administrator confirm the address, after which other organizations can add it', async () => {
    const { mallory, victimOwner, malloryOrg, victimOrg } = await twoOrganizations(harness, 'c');
    const added = (
      await addMember(harness, mallory, malloryOrg, 'dev@victim.example', 'viewer').expect(201)
    ).body as AddResult;
    await request(server)
      .post('/v1/auth/activate')
      .send({ activationToken: added.activationToken, password: PASSWORD })
      .expect(204);
    const [row] = await harness.dataSource.query<{ id: string; email_verified_at: Date | null }[]>(
      `SELECT id, email_verified_at FROM users WHERE email_normalized = 'dev@victim.example'`,
    );
    expect(row?.email_verified_at).toBeNull();

    // Only an instance administrator may confirm it.
    await harness
      .as(victimOwner)
      .post(`/v1/admin/users/${row?.id ?? ''}/verify-email`)
      .expect(403);
    await harness.createUser('root-c@example.test', 'Root');
    await harness.dataSource.query(
      `UPDATE users SET is_instance_admin = true WHERE email_normalized = 'root-c@example.test'`,
    );
    const root = await harness.login('root-c@example.test');
    const verified = (
      await harness
        .as(root)
        .post(`/v1/admin/users/${row?.id ?? ''}/verify-email`)
        .expect(200)
    ).body as { emailVerified: boolean };
    expect(verified.emailVerified).toBe(true);
    const [audit] = await harness.dataSource.query<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM audit_logs WHERE action = 'user.email_verified' AND resource_id = $1`,
      [row?.id],
    );
    expect(audit?.n).toBe(1);

    await addMember(harness, victimOwner, victimOrg, 'dev@victim.example', 'publisher').expect(201);
  });

  it('does not treat an administrator-issued reset as proof of the mailbox', async () => {
    const { mallory, victimOwner, malloryOrg, victimOrg } = await twoOrganizations(harness, 'd');
    const added = (
      await addMember(harness, mallory, malloryOrg, 'ops@victim.example', 'viewer').expect(201)
    ).body as AddResult;
    await request(server)
      .post('/v1/auth/activate')
      .send({ activationToken: added.activationToken, password: PASSWORD })
      .expect(204);
    await harness.createUser('root-d@example.test', 'Root');
    await harness.dataSource.query(
      `UPDATE users SET is_instance_admin = true WHERE email_normalized = 'root-d@example.test'`,
    );
    const root = await harness.login('root-d@example.test');
    const [row] = await harness.dataSource.query<{ id: string }[]>(
      `SELECT id FROM users WHERE email_normalized = 'ops@victim.example'`,
    );
    const reset = (
      await harness
        .as(root)
        .post(`/v1/admin/users/${row?.id ?? ''}/password-reset`)
        .expect(201)
    ).body as { resetToken: string };
    await request(server)
      .post('/v1/auth/password-reset/complete')
      .send({ resetToken: reset.resetToken, password: 'another passphrase here' })
      .expect(204);
    const refused = await addMember(harness, victimOwner, victimOrg, 'ops@victim.example', 'admin');
    expect((refused.body as { code: string }).code).toBe('account_unverified');
  });
});

describeIntegration('Proven mailbox before sharing an account (email on)', () => {
  let harness: Harness;
  let server: Server;

  const tokenFor = async (recipient: string, path: string): Promise<string> => {
    const rows = await harness.dataSource.query<{ body_text: string }[]>(
      `SELECT body_text FROM email_messages WHERE recipient = $1 ORDER BY created_at DESC LIMIT 1`,
      [recipient],
    );
    const match = new RegExp(`${PUBLIC_URL}${path}#token=([A-Za-z0-9_%-]+)`).exec(
      rows[0]?.body_text ?? '',
    );
    if (!match?.[1]) throw new Error(`no ${path} link for ${recipient}`);
    return decodeURIComponent(match[1]);
  };

  beforeAll(async () => {
    harness = await startHarness(
      testConfig({
        SMTP_URL: 'smtp://127.0.0.1:1025',
        MAIL_FROM: 'Shipmap <shipmap@example.test>',
        PUBLIC_URL,
      }),
    );
    server = harness.server;
  });
  afterAll(async () => harness?.close());

  it('emails the activation token instead of showing it, and activation proves the mailbox', async () => {
    const { mallory, victimOwner, malloryOrg, victimOrg } = await twoOrganizations(harness, 'e');
    const added = (
      await addMember(harness, mallory, malloryOrg, 'lead@victim.example', 'viewer').expect(201)
    ).body as AddResult;
    expect(added.emailQueued).toBe(true);
    expect(added.activationToken).toBeUndefined();

    // Still pending with a token only the mailbox has: another organization may add it.
    await addMember(harness, victimOwner, victimOrg, 'lead@victim.example', 'admin').expect(201);

    await request(server)
      .post('/v1/auth/activate')
      .send({
        activationToken: await tokenFor('lead@victim.example', '/activate'),
        password: PASSWORD,
      })
      .expect(204);
    const [row] = await harness.dataSource.query<{ email_verified_at: Date | null }[]>(
      `SELECT email_verified_at FROM users WHERE email_normalized = 'lead@victim.example'`,
    );
    expect(row?.email_verified_at).not.toBeNull();
  });

  it('does not show a reissued token when it was emailed', async () => {
    const { mallory, malloryOrg } = await twoOrganizations(harness, 'f');
    await addMember(harness, mallory, malloryOrg, 'new@victim.example', 'viewer').expect(201);
    const [row] = await harness.dataSource.query<{ id: string }[]>(
      `SELECT id FROM users WHERE email_normalized = 'new@victim.example'`,
    );
    const reissued = (
      await harness
        .as(mallory)
        .post(`/v1/organizations/${malloryOrg}/members/${row?.id ?? ''}/activation-token`)
        .expect(201)
    ).body as AddResult;
    expect(reissued.emailQueued).toBe(true);
    expect(reissued.activationToken).toBeUndefined();
  });

  it('counts a password reset completed from the email as proof', async () => {
    const { mallory, victimOwner, malloryOrg, victimOrg } = await twoOrganizations(harness, 'g');
    // An account whose activation token Mallory saw (as before ADR 0022).
    await addMember(harness, mallory, malloryOrg, 'qa@victim.example', 'viewer').expect(201);
    await harness.dataSource.query(
      `UPDATE users SET status = 'active', password_hash = (SELECT password_hash FROM users
         WHERE email_normalized = 'mallory-g@example.test'), activation_token_hash = NULL,
         activation_expires_at = NULL, activation_token_disclosed = false
       WHERE email_normalized = 'qa@victim.example'`,
    );
    const refused = await addMember(harness, victimOwner, victimOrg, 'qa@victim.example', 'admin');
    expect((refused.body as { code: string }).code).toBe('account_unverified');

    // The real owner resets the password through their mailbox.
    await request(server)
      .post('/v1/auth/password-reset')
      .send({ email: 'qa@victim.example' })
      .expect(202);
    await request(server)
      .post('/v1/auth/password-reset/complete')
      .send({
        resetToken: await tokenFor('qa@victim.example', '/reset-password'),
        password: 'their own new passphrase',
      })
      .expect(204);
    await addMember(harness, victimOwner, victimOrg, 'qa@victim.example', 'admin').expect(201);
  });
});
