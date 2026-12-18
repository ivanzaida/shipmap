import request from 'supertest';
import { PasswordHasher } from './auth/password-hasher';
import {
  PASSWORD,
  TEST_DATABASE_URL,
  startHarness,
  testConfig,
  type Harness,
  type Session,
} from './test-support/integration-harness';

const describeIntegration = TEST_DATABASE_URL ? describe : describe.skip;

const createOrganization = async (harness: Harness, session: Session, slug: string) =>
  (
    (await harness.as(session).post('/v1/organizations', { slug, name: slug }).expect(201))
      .body as { id: string }
  ).id;

/** Limits on unauthenticated token redemption (activation, reset completion). */
describeIntegration('Limits on redeeming account tokens', () => {
  let harness: Harness;

  beforeAll(async () => {
    // 1 login attempt → 10 token redemptions per address and window.
    harness = await startHarness(testConfig({ LOGIN_RATE_LIMIT_ATTEMPTS: 1 }));
  });
  afterAll(async () => harness?.close());

  it('hashes no password for an unknown token, and limits guessing per network address', async () => {
    const hash = jest.spyOn(harness.app.get(PasswordHasher), 'hash');
    for (let i = 0; i < 5; i += 1) {
      await request(harness.server)
        .post('/v1/auth/activate')
        .send({ activationToken: `guess-${i}`, password: PASSWORD })
        .expect(401);
      await request(harness.server)
        .post('/v1/auth/password-reset/complete')
        .send({ resetToken: `guess-${i}`, password: PASSWORD })
        .expect(401);
    }
    expect(hash).not.toHaveBeenCalled();
    hash.mockRestore();

    // Activation and reset completion share the budget; the 11th is refused
    // even with a real token, before the token is looked at.
    await harness.createUser('owner@example.test');
    const owner = await harness.login('owner@example.test');
    const orgId = await createOrganization(harness, owner, 'acme');
    const added = (
      await harness
        .as(owner)
        .post(`/v1/organizations/${orgId}/members`, { email: 'new@example.test', role: 'viewer' })
        .expect(201)
    ).body as { activationToken: string };
    const refused = await request(harness.server)
      .post('/v1/auth/activate')
      .send({ activationToken: added.activationToken, password: PASSWORD });
    expect(refused.status).toBe(429);
    expect((refused.body as { code: string }).code).toBe('rate_limited');
    const [row] = await harness.dataSource.query<{ status: string }[]>(
      `SELECT status FROM users WHERE email_normalized = 'new@example.test'`,
    );
    expect(row?.status).toBe('pending');
  });
});

describeIntegration('Limits on invitation email', () => {
  let harness: Harness;
  let owner: Session;
  let orgId: string;

  beforeAll(async () => {
    harness = await startHarness(
      testConfig({
        SMTP_URL: 'smtp://127.0.0.1:1025',
        MAIL_FROM: 'Shipmap <shipmap@example.test>',
        PUBLIC_URL: 'https://shipmap.example.test',
        INVITATION_EMAIL_RATE_LIMIT_PER_HOUR: 7,
      }),
    );
    await harness.createUser('owner@example.test');
    owner = await harness.login('owner@example.test');
    orgId = await createOrganization(harness, owner, 'acme');
  });
  afterAll(async () => harness?.close());

  const add = (email: string) =>
    harness.as(owner).post(`/v1/organizations/${orgId}/members`, { email, role: 'viewer' });

  it('sends one address at most five invitations an hour, then refuses without changing anything', async () => {
    const added = (await add('pat@example.test').expect(201)).body as {
      member: { userId: string };
    };
    const reissue = () =>
      harness
        .as(owner)
        .post(`/v1/organizations/${orgId}/members/${added.member.userId}/activation-token`);
    for (let i = 0; i < 4; i += 1) {
      await reissue().expect(201);
    }
    const [before] = await harness.dataSource.query<{ activation_token_hash: string }[]>(
      `SELECT activation_token_hash FROM users WHERE email_normalized = 'pat@example.test'`,
    );
    const refused = await reissue();
    expect(refused.status).toBe(429);
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    const [after] = await harness.dataSource.query<{ activation_token_hash: string }[]>(
      `SELECT activation_token_hash FROM users WHERE email_normalized = 'pat@example.test'`,
    );
    // The refused reissue rolled back: the emailed token still works.
    expect(after?.activation_token_hash).toBe(before?.activation_token_hash);
  });

  it('caps the invitations one organization sends per hour', async () => {
    const other = await createOrganization(harness, owner, 'other');
    const invite = (email: string) =>
      harness.as(owner).post(`/v1/organizations/${other}/members`, { email, role: 'viewer' });
    for (let i = 0; i < 7; i += 1) {
      await invite(`person-${i}@example.test`).expect(201);
    }
    const refused = await invite('one-too-many@example.test');
    expect(refused.status).toBe(429);
    const members = (await harness.as(owner).get(`/v1/organizations/${other}/members`).expect(200))
      .body as { items: { email: string }[] };
    expect(members.items.map((member) => member.email)).not.toContain('one-too-many@example.test');
    const [count] = await harness.dataSource.query<{ n: string }[]>(
      `SELECT count(*) AS n FROM users WHERE email_normalized = 'one-too-many@example.test'`,
    );
    expect(Number(count?.n)).toBe(0);
  });
});

describeIntegration('Limits on webhook test deliveries', () => {
  let harness: Harness;

  beforeAll(async () => {
    harness = await startHarness(testConfig({ WEBHOOK_PING_RATE_LIMIT_PER_HOUR: 2 }));
  });
  afterAll(async () => harness?.close());

  it('limits pings per webhook', async () => {
    await harness.createUser('owner@example.test');
    const owner = await harness.login('owner@example.test');
    const orgId = await createOrganization(harness, owner, 'acme');
    const app = (
      await harness
        .as(owner)
        .post(`/v1/organizations/${orgId}/applications`, { slug: 'desk', name: 'Desk' })
        .expect(201)
    ).body as { id: string };
    const webhook = async () =>
      (
        (
          await harness
            .as(owner)
            .post(`/v1/applications/${app.id}/webhooks`, {
              url: 'https://hooks.example.com/shipmap',
              eventTypes: ['release.published'],
            })
            .expect(201)
        ).body as { endpoint: { id: string } }
      ).endpoint.id;
    const first = await webhook();
    const second = await webhook();
    const ping = (id: string) => harness.as(owner).post(`/v1/webhooks/${id}/ping`);
    await ping(first).expect(202);
    await ping(first).expect(202);
    const refused = await ping(first);
    expect(refused.status).toBe(429);
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    // Another webhook has its own budget; the refused ping queued nothing.
    await ping(second).expect(202);
    const [count] = await harness.dataSource.query<{ n: string }[]>(
      `SELECT count(*) AS n FROM webhook_deliveries WHERE endpoint_id = $1`,
      [first],
    );
    expect(Number(count?.n)).toBe(2);
  });
});
