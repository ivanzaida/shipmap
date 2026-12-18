import type { Server } from 'node:http';
import request from 'supertest';
import type { DataSource } from 'typeorm';
import {
  PASSWORD,
  TEST_DATABASE_URL,
  startHarness,
  testConfig,
  type Harness,
  type Session,
  type TestClock,
} from './test-support/integration-harness';

const describeIntegration = TEST_DATABASE_URL ? describe : describe.skip;

const PUBLIC_URL = 'https://shipmap.example.test';
const NEW_PASSWORD = 'a brand new passphrase';

interface Queued {
  kind: string;
  recipient: string;
  subject: string;
  body_text: string;
  user_id: string | null;
}

/** ADR 0012: account email is queued with the change that causes it. */
describeIntegration('Email: invitations and password reset (HTTP + PostgreSQL)', () => {
  let harness: Harness;
  let server: Server;
  let dataSource: DataSource;
  let clock: TestClock;
  let owner: Session;
  let orgId: string;

  const queued = async (recipient: string): Promise<Queued[]> =>
    (await dataSource.query(
      `SELECT kind, recipient, subject, body_text, user_id FROM email_messages
        WHERE recipient = $1 ORDER BY created_at, id`,
      [recipient],
    )) as Queued[];
  const tokenIn = (body: string, path: string): string => {
    const match = new RegExp(`${PUBLIC_URL}${path}#token=([A-Za-z0-9_%-]+)`).exec(body);
    if (!match?.[1]) {
      throw new Error(`no ${path} link in the email`);
    }
    return decodeURIComponent(match[1]);
  };
  const requestReset = (email: string) =>
    request(server).post('/v1/auth/password-reset').send({ email });

  beforeAll(async () => {
    harness = await startHarness(
      testConfig({
        SMTP_URL: 'smtp://127.0.0.1:1025',
        MAIL_FROM: 'Shipmap <shipmap@example.test>',
        PUBLIC_URL,
      }),
    );
    ({ server, dataSource, clock } = harness);
    await harness.createUser('owner@example.test', 'Dana Owner');
    owner = await harness.login('owner@example.test');
    orgId = (
      (
        await harness
          .as(owner)
          .post('/v1/organizations', { slug: 'acme', name: 'Acme' })
          .expect(201)
      ).body as { id: string }
    ).id;
  }, 60_000);

  afterAll(async () => {
    await harness?.close();
  });

  afterEach(() => {
    clock.reset();
  });

  it('tells a signed-out dashboard only whether email is on', async () => {
    const response = await request(server).get('/v1/instance').expect(200);
    expect(response.body).toEqual({ emailEnabled: true });
  });

  describe('invitations', () => {
    it('emails a new member an activation link that activates the account', async () => {
      const added = await harness
        .as(owner)
        .post(`/v1/organizations/${orgId}/members`, { email: 'Oleh@Example.test', role: 'analyst' })
        .expect(201);
      const body = added.body as { activationToken?: string; emailQueued: boolean };
      expect(body.emailQueued).toBe(true);
      // The token goes only to the mailbox (ADR 0022).
      expect(body.activationToken).toBeUndefined();

      const [invitation, ...rest] = await queued('oleh@example.test');
      expect(rest).toHaveLength(0);
      expect(invitation).toMatchObject({
        kind: 'invitation',
        subject: 'Dana Owner added you to Acme on Shipmap',
      });
      expect(invitation?.body_text).toContain('as an analyst');
      const token = tokenIn(invitation?.body_text ?? '', '/activate');

      await request(server)
        .post('/v1/auth/activate')
        .send({ activationToken: token, password: PASSWORD })
        .expect(204);
      await harness.login('oleh@example.test');
    });

    it('sends a new invitation with a reissued token, and the old link stops working', async () => {
      const added = await harness
        .as(owner)
        .post(`/v1/organizations/${orgId}/members`, { email: 'late@example.test', role: 'viewer' })
        .expect(201);
      const userId = (added.body as { member: { userId: string } }).member.userId;
      const firstToken = tokenIn(
        (await queued('late@example.test'))[0]?.body_text ?? '',
        '/activate',
      );

      const reissued = await harness
        .as(owner)
        .post(`/v1/organizations/${orgId}/members/${userId}/activation-token`)
        .expect(201);
      expect((reissued.body as { emailQueued: boolean }).emailQueued).toBe(true);
      const emails = await queued('late@example.test');
      expect(emails.map((email) => email.kind)).toEqual(['invitation', 'invitation']);
      const secondToken = tokenIn(emails[1]?.body_text ?? '', '/activate');
      expect(secondToken).not.toBe(firstToken);

      const rejected = await request(server)
        .post('/v1/auth/activate')
        .send({ activationToken: firstToken, password: PASSWORD })
        .expect(401);
      expect(rejected.body).toMatchObject({ code: 'invalid_activation_token' });
      await request(server)
        .post('/v1/auth/activate')
        .send({ activationToken: secondToken, password: PASSWORD })
        .expect(204);
    });

    it('tells an existing active account it was added, without a token', async () => {
      await harness.createUser('nadia@example.test', 'Nadia');
      const added = await harness
        .as(owner)
        .post(`/v1/organizations/${orgId}/members`, {
          email: 'nadia@example.test',
          role: 'publisher',
        })
        .expect(201);
      expect(added.body).toMatchObject({ emailQueued: true });
      expect(added.body).not.toHaveProperty('activationToken');
      const [note] = await queued('nadia@example.test');
      expect(note?.kind).toBe('added_to_organization');
      expect(note?.body_text).toContain('as a publisher');
      expect(note?.body_text).not.toContain('#token=');
    });

    it('sends nothing when a pending account joins a second organization', async () => {
      await harness
        .as(owner)
        .post(`/v1/organizations/${orgId}/members`, {
          email: 'pending@example.test',
          role: 'viewer',
        })
        .expect(201);
      const other = (
        (
          await harness
            .as(owner)
            .post('/v1/organizations', { slug: 'globex', name: 'Globex' })
            .expect(201)
        ).body as { id: string }
      ).id;
      const added = await harness
        .as(owner)
        .post(`/v1/organizations/${other}/members`, {
          email: 'pending@example.test',
          role: 'viewer',
        })
        .expect(201);
      expect(added.body).toMatchObject({ emailQueued: false });
      expect((await queued('pending@example.test')).map((email) => email.kind)).toEqual([
        'invitation',
      ]);
    });
  });

  describe('password reset', () => {
    beforeAll(async () => {
      await harness.createUser('reset@example.test', 'Reset Me');
    });

    it('answers 202 for any address and emails only an active account', async () => {
      await requestReset('nobody@example.test').expect(202);
      await requestReset('pending@example.test').expect(202);
      await requestReset('not an email').expect(202);
      expect(await queued('nobody@example.test')).toHaveLength(0);
      expect(
        (await queued('pending@example.test')).filter((email) => email.kind === 'password_reset'),
      ).toHaveLength(0);

      await requestReset('Reset@Example.test').expect(202);
      const [reset] = await queued('reset@example.test');
      expect(reset).toMatchObject({
        kind: 'password_reset',
        subject: 'Reset your Shipmap password',
      });
      expect(reset?.body_text).toContain(`${PUBLIC_URL}/reset-password#token=`);
      expect(reset?.body_text).not.toContain('?token=');
    });

    it('sets the password once, signs out every session and sends a notice', async () => {
      const session = await harness.login('reset@example.test');
      await requestReset('reset@example.test').expect(202);
      const emails = await queued('reset@example.test');
      const token = tokenIn(emails[emails.length - 1]?.body_text ?? '', '/reset-password');

      await request(server)
        .post('/v1/auth/password-reset/complete')
        .send({ resetToken: token, password: NEW_PASSWORD })
        .expect(204);

      await harness.as(session).get('/v1/me').expect(401);
      await request(server)
        .post('/v1/auth/refresh')
        .send({ refreshToken: session.refreshToken })
        .expect(401);
      await request(server)
        .post('/v1/auth/login')
        .send({ email: 'reset@example.test', password: PASSWORD })
        .expect(401);
      await harness.login('reset@example.test', NEW_PASSWORD);

      const after = await queued('reset@example.test');
      expect(after[after.length - 1]).toMatchObject({ kind: 'password_changed' });
      expect(after[after.length - 1]?.body_text).toContain('with a reset link');

      const reused = await request(server)
        .post('/v1/auth/password-reset/complete')
        .send({ resetToken: token, password: 'yet another passphrase' })
        .expect(401);
      expect(reused.body).toMatchObject({ code: 'invalid_reset_token' });
    });

    it('rejects an expired link, a replaced link and a made-up one alike', async () => {
      await harness.createUser('expire@example.test');
      await requestReset('expire@example.test').expect(202);
      const older = tokenIn(
        (await queued('expire@example.test')).at(-1)?.body_text ?? '',
        '/reset-password',
      );
      await requestReset('expire@example.test').expect(202);
      const newer = tokenIn(
        (await queued('expire@example.test')).at(-1)?.body_text ?? '',
        '/reset-password',
      );
      expect(newer).not.toBe(older);

      const complete = (resetToken: string) =>
        request(server)
          .post('/v1/auth/password-reset/complete')
          .send({ resetToken, password: 'replacement passphrase' });
      const replaced = await complete(older).expect(401);
      const madeUp = await complete('not-a-real-token').expect(401);
      clock.advance(61 * 60_000);
      const expired = await complete(newer).expect(401);
      for (const response of [replaced, madeUp, expired]) {
        expect(response.body).toMatchObject({ code: 'invalid_reset_token' });
      }
      await harness.login('expire@example.test');
    });

    it('limits reset emails per address', async () => {
      await harness.createUser('flood@example.test');
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await requestReset('flood@example.test').expect(202);
      }
      const limited = await requestReset('flood@example.test').expect(429);
      expect(limited.body).toMatchObject({ code: 'rate_limited' });
      expect(await queued('flood@example.test')).toHaveLength(3);
    });

    it('a password change in Account sends a notice and voids a pending reset link', async () => {
      await harness.createUser('account@example.test');
      const session = await harness.login('account@example.test');
      await requestReset('account@example.test').expect(202);
      const token = tokenIn(
        (await queued('account@example.test'))[0]?.body_text ?? '',
        '/reset-password',
      );

      await harness
        .as(session)
        .post('/v1/me/password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD })
        .expect(200);
      const emails = await queued('account@example.test');
      expect(emails.map((email) => email.kind)).toEqual(['password_reset', 'password_changed']);
      expect(emails[1]?.body_text).toContain('in Account');

      await request(server)
        .post('/v1/auth/password-reset/complete')
        .send({ resetToken: token, password: 'replacement passphrase' })
        .expect(401);
    });

    it('does not reset a password through a pending account', async () => {
      const pending = (await dataSource.query(
        `SELECT password_reset_token_hash FROM users WHERE email_normalized = 'pending@example.test'`,
      )) as { password_reset_token_hash: string | null }[];
      expect(pending[0]?.password_reset_token_hash).toBeNull();
    });
  });
});

describeIntegration('Email off (HTTP + PostgreSQL)', () => {
  let harness: Harness;

  beforeAll(async () => {
    harness = await startHarness();
  }, 60_000);

  afterAll(async () => {
    await harness?.close();
  });

  it('queues nothing and keeps the manual flows', async () => {
    await request(harness.server).get('/v1/instance').expect(200, { emailEnabled: false });
    const refused = await request(harness.server)
      .post('/v1/auth/password-reset')
      .send({ email: 'anyone@example.test' })
      .expect(409);
    expect(refused.body).toMatchObject({ code: 'email_disabled' });

    await harness.createUser('owner@example.test');
    const owner = await harness.login('owner@example.test');
    const org = (
      (await harness.as(owner).post('/v1/organizations', { slug: 'off', name: 'Off' }).expect(201))
        .body as { id: string }
    ).id;
    const added = await harness
      .as(owner)
      .post(`/v1/organizations/${org}/members`, { email: 'new@example.test', role: 'viewer' })
      .expect(201);
    expect(added.body).toMatchObject({ emailQueued: false });
    expect(added.body).toHaveProperty('activationToken');

    await harness
      .as(owner)
      .post('/v1/me/password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD })
      .expect(200);
    const rows = (await harness.dataSource.query(
      `SELECT count(*)::int AS n FROM email_messages`,
    )) as {
      n: number;
    }[];
    expect(rows[0]?.n).toBe(0);
  });
});
