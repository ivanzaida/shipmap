import type { INestApplication } from '@nestjs/common';
import type { Server } from 'node:http';
import request from 'supertest';
import type { DataSource } from 'typeorm';
import { ApiKeysService } from './api-keys/api-keys.service';
import type { PasswordHasher } from './auth/password-hasher';
import { BootstrapError, bootstrapOwner } from './bootstrap/bootstrap-owner';
import {
  PASSWORD,
  TEST_DATABASE_URL,
  startHarness,
  type Harness,
  type Session,
  type TestClock,
} from './test-support/integration-harness';

const describeIntegration = TEST_DATABASE_URL ? describe : describe.skip;

describeIntegration('M1 identity, tenancy and access control (HTTP + PostgreSQL)', () => {
  let harness: Harness;
  let app: INestApplication;
  let server: Server;
  let dataSource: DataSource;
  let clock: TestClock;
  let hasher: PasswordHasher;

  const createUser = (email: string, displayName = email): Promise<string> =>
    harness.createUser(email, displayName);
  const login = (email: string, password = PASSWORD): Promise<Session> =>
    harness.login(email, password);
  const as = (session: Session) => harness.as(session);

  beforeAll(async () => {
    harness = await startHarness();
    ({ app, server, dataSource, clock, hasher } = harness);
  }, 60_000);

  afterAll(async () => {
    await harness?.close();
  });

  afterEach(() => {
    clock.reset();
  });

  describe('authentication and token lifecycle', () => {
    beforeAll(async () => {
      await createUser('auth@example.test');
    });

    it('rejects wrong passwords and unknown accounts identically', async () => {
      const wrong = await request(server)
        .post('/v1/auth/login')
        .send({ email: 'auth@example.test', password: 'not the password' })
        .expect(401);
      const unknown = await request(server)
        .post('/v1/auth/login')
        .send({ email: 'nobody@example.test', password: 'not the password' })
        .expect(401);
      expect(wrong.body).toMatchObject({ code: 'invalid_credentials' });
      expect(unknown.body).toMatchObject({ code: 'invalid_credentials' });
      expect((wrong.body as { message: string }).message).toBe(
        (unknown.body as { message: string }).message,
      );
    });

    it('requires a valid bearer token on protected routes', async () => {
      const missing = await request(server).get('/v1/me').expect(401);
      expect(missing.body).toMatchObject({ code: 'unauthorized' });
      await request(server).get('/v1/me').set('Authorization', 'Bearer not.a.jwt').expect(401);
      const session = await login('auth@example.test');
      const me = await as(session).get('/v1/me').expect(200);
      expect(me.body).toMatchObject({ user: { email: 'auth@example.test' }, memberships: [] });
    });

    it('rejects an access token signed with a different secret', async () => {
      const { JwtService } = await import('@nestjs/jwt');
      const forged = await new JwtService({ secret: 'x'.repeat(40) }).signAsync(
        {
          sub: '00000000-0000-4000-8000-000000000000',
          sid: '00000000-0000-4000-8000-000000000000',
          typ: 'access',
        },
        { issuer: 'shipmap', audience: 'shipmap-api', expiresIn: 60 },
      );
      await request(server).get('/v1/me').set('Authorization', `Bearer ${forged}`).expect(401);
    });

    it('rotates refresh tokens and revokes the session when a used token is replayed', async () => {
      const first = await login('auth@example.test');
      const rotated = await request(server)
        .post('/v1/auth/refresh')
        .send({ refreshToken: first.refreshToken })
        .expect(200);
      const second = rotated.body as Session;
      expect(second.refreshToken).not.toBe(first.refreshToken);
      await as(second).get('/v1/me').expect(200);

      const replay = await request(server)
        .post('/v1/auth/refresh')
        .send({ refreshToken: first.refreshToken })
        .expect(401);
      expect(replay.body).toMatchObject({ code: 'invalid_refresh_token' });

      // The whole session is now revoked: both the rotated refresh token and
      // the access token issued alongside it stop working immediately.
      await request(server)
        .post('/v1/auth/refresh')
        .send({ refreshToken: second.refreshToken })
        .expect(401);
      await as(second).get('/v1/me').expect(401);
    });

    it('expires refresh tokens', async () => {
      const session = await login('auth@example.test');
      clock.advance(3601 * 1000);
      await request(server)
        .post('/v1/auth/refresh')
        .send({ refreshToken: session.refreshToken })
        .expect(401);
    });

    it('logout invalidates the session and its access token', async () => {
      const session = await login('auth@example.test');
      await as(session).get('/v1/me').expect(200);
      await request(server)
        .post('/v1/auth/logout')
        .send({ refreshToken: session.refreshToken })
        .expect(204);
      await as(session).get('/v1/me').expect(401);
      await request(server)
        .post('/v1/auth/refresh')
        .send({ refreshToken: session.refreshToken })
        .expect(401);
      // Logging out with an unknown token is a silent no-op.
      await request(server).post('/v1/auth/logout').send({ refreshToken: 'unknown' }).expect(204);
    });

    it('rate limits repeated login attempts per account', async () => {
      await createUser('ratelimit@example.test');
      for (let attempt = 0; attempt < 5; attempt += 1) {
        await request(server)
          .post('/v1/auth/login')
          .send({ email: 'ratelimit@example.test', password: 'wrong password' })
          .expect(401);
      }
      const limited = await request(server)
        .post('/v1/auth/login')
        .send({ email: 'RateLimit@Example.test', password: PASSWORD })
        .expect(429);
      expect(limited.body).toMatchObject({ code: 'rate_limited' });
    });

    it('validates input and echoes request IDs in the error envelope', async () => {
      const response = await request(server)
        .post('/v1/auth/login')
        .set('X-Request-Id', 'client-request-0001')
        .send({ email: 'x' })
        .expect(400);
      expect(response.headers['x-request-id']).toBe('client-request-0001');
      expect(response.body).toMatchObject({
        code: 'validation_failed',
        requestId: 'client-request-0001',
      });
    });
  });

  describe('tenancy, roles and resources', () => {
    let alice: Session;
    let bob: Session;
    let aliceId: string;
    let orgA: string;
    let orgB: string;
    let appA: string;
    let appB: string;
    let channelA: string;
    let apiKeyA: string;

    beforeAll(async () => {
      aliceId = await createUser('alice@example.test', 'Alice');
      await createUser('bob@example.test', 'Bob');
      alice = await login('alice@example.test');
      bob = await login('bob@example.test');

      orgA = (
        (await as(alice).post('/v1/organizations', { slug: 'acme', name: 'Acme' }).expect(201))
          .body as { id: string }
      ).id;
      orgB = (
        (await as(bob).post('/v1/organizations', { slug: 'globex', name: 'Globex' }).expect(201))
          .body as { id: string }
      ).id;
      appA = (
        (
          await as(alice)
            .post(`/v1/organizations/${orgA}/applications`, { slug: 'desk', name: 'Desk' })
            .expect(201)
        ).body as { id: string }
      ).id;
      appB = (
        (
          await as(bob)
            .post(`/v1/organizations/${orgB}/applications`, { slug: 'desk', name: 'Desk' })
            .expect(201)
        ).body as { id: string }
      ).id;
      channelA = (
        (
          await as(alice)
            .post(`/v1/applications/${appA}/channels`, { slug: 'beta', name: 'Beta' })
            .expect(201)
        ).body as { id: string }
      ).id;
      apiKeyA = (
        (
          await as(alice)
            .post(`/v1/applications/${appA}/api-keys`, {
              name: 'ci',
              scopes: ['releases.write'],
              expiresInDays: 30,
            })
            .expect(201)
        ).body as { apiKey: { id: string } }
      ).apiKey.id;
    });

    it('creates a stable default channel with every application', async () => {
      const app = await as(alice).get(`/v1/applications/${appA}`).expect(200);
      const channels = await as(alice).get(`/v1/applications/${appA}/channels`).expect(200);
      const items = (channels.body as { items: { id: string; slug: string }[] }).items;
      const stable = items.find((channel) => channel.slug === 'stable');
      expect(stable).toBeDefined();
      expect((app.body as { defaultChannelId: string }).defaultChannelId).toBe(stable?.id);
    });

    it('rejects duplicate slugs with 409', async () => {
      await as(alice).post('/v1/organizations', { slug: 'acme', name: 'Again' }).expect(409);
      await as(alice)
        .post(`/v1/organizations/${orgA}/applications`, { slug: 'desk', name: 'Again' })
        .expect(409);
      // Slugs are only unique within their parent.
      expect(appB).not.toBe(appA);
    });

    it("hides tenant A's resources from a member of tenant B behind 404s", async () => {
      const probes: [string, () => request.Test][] = [
        ['GET org', () => as(bob).get(`/v1/organizations/${orgA}`)],
        ['PATCH org', () => as(bob).patch(`/v1/organizations/${orgA}`, { name: 'Pwned' })],
        ['GET members', () => as(bob).get(`/v1/organizations/${orgA}/members`)],
        [
          'POST member',
          () =>
            as(bob).post(`/v1/organizations/${orgA}/members`, {
              email: 'bob@example.test',
              role: 'owner',
            }),
        ],
        [
          'PATCH member',
          () => as(bob).patch(`/v1/organizations/${orgA}/members/${aliceId}`, { role: 'viewer' }),
        ],
        ['DELETE member', () => as(bob).delete(`/v1/organizations/${orgA}/members/${aliceId}`)],
        [
          'POST activation token',
          () => as(bob).post(`/v1/organizations/${orgA}/members/${aliceId}/activation-token`),
        ],
        ['GET apps', () => as(bob).get(`/v1/organizations/${orgA}/applications`)],
        [
          'POST app',
          () => as(bob).post(`/v1/organizations/${orgA}/applications`, { slug: 'x1', name: 'X' }),
        ],
        ['GET app', () => as(bob).get(`/v1/applications/${appA}`)],
        ['PATCH app', () => as(bob).patch(`/v1/applications/${appA}`, { name: 'Pwned' })],
        ['GET channels', () => as(bob).get(`/v1/applications/${appA}/channels`)],
        [
          'POST channel',
          () => as(bob).post(`/v1/applications/${appA}/channels`, { slug: 'x1', name: 'X' }),
        ],
        ['GET channel', () => as(bob).get(`/v1/channels/${channelA}`)],
        ['GET api keys', () => as(bob).get(`/v1/applications/${appA}/api-keys`)],
        [
          'POST api key',
          () =>
            as(bob).post(`/v1/applications/${appA}/api-keys`, {
              name: 'x',
              scopes: ['releases.publish'],
              expiresInDays: 1,
            }),
        ],
        ['POST revoke key', () => as(bob).post(`/v1/api-keys/${apiKeyA}/revoke`)],
        ['GET audit', () => as(bob).get(`/v1/organizations/${orgA}/audit`)],
        [
          'GET audit of an app',
          () => as(bob).get(`/v1/organizations/${orgA}/audit?applicationId=${appA}`),
        ],
      ];
      for (const [label, probe] of probes) {
        const response = await probe();
        expect({ label, status: response.status }).toEqual({ label, status: 404 });
        expect(response.body).toMatchObject({ code: 'not_found' });
      }

      const orgs = await as(bob).get('/v1/organizations').expect(200);
      const ids = (orgs.body as { items: { id: string }[] }).items.map((org) => org.id);
      expect(ids).toEqual([orgB]);

      // Nothing in tenant A changed.
      const app = await as(alice).get(`/v1/applications/${appA}`).expect(200);
      expect((app.body as { name: string }).name).toBe('Desk');
      const key = await as(alice).get(`/v1/applications/${appA}/api-keys`).expect(200);
      expect(
        (key.body as { items: { revokedAt: string | null }[] }).items[0]?.revokedAt,
      ).toBeNull();
    });

    it("cannot point an application's default channel at another tenant's channel", async () => {
      const response = await as(bob)
        .patch(`/v1/applications/${appB}`, { defaultChannelId: channelA })
        .expect(400);
      expect(response.body).toMatchObject({ code: 'validation_failed' });
    });

    it('enforces the role capability matrix over HTTP', async () => {
      const sessions: Record<string, Session> = {};
      for (const role of ['admin', 'publisher', 'analyst', 'viewer'] as const) {
        const email = `${role}@example.test`;
        await createUser(email);
        await as(alice).post(`/v1/organizations/${orgA}/members`, { email, role }).expect(201);
        sessions[role] = await login(email);
      }
      const s = (role: string): Session => {
        const session = sessions[role];
        if (!session) {
          throw new Error(`missing session for ${role}`);
        }
        return session;
      };

      for (const role of ['admin', 'publisher', 'analyst', 'viewer']) {
        await as(s(role)).get(`/v1/applications/${appA}`).expect(200);
        await as(s(role)).get(`/v1/organizations/${orgA}/members`).expect(200);
      }

      const appCreate = { slug: 'tool', name: 'Tool' };
      for (const role of ['publisher', 'analyst', 'viewer']) {
        const denied = await as(s(role))
          .post(`/v1/organizations/${orgA}/applications`, appCreate)
          .expect(403);
        expect(denied.body).toMatchObject({ code: 'forbidden' });
        await as(s(role))
          .post(`/v1/applications/${appA}/api-keys`, {
            name: 'x',
            scopes: ['releases.read'],
            expiresInDays: 1,
          })
          .expect(403);
        await as(s(role)).get(`/v1/organizations/${orgA}/audit`).expect(403);
        await as(s(role))
          .post(`/v1/organizations/${orgA}/members`, { email: 'z@example.test', role: 'viewer' })
          .expect(403);
      }

      await as(s('admin')).post(`/v1/organizations/${orgA}/applications`, appCreate).expect(201);
      await as(s('admin')).get(`/v1/organizations/${orgA}/audit`).expect(200);
      await as(s('admin')).patch(`/v1/organizations/${orgA}`, { name: 'Renamed' }).expect(403);
      await as(alice).patch(`/v1/organizations/${orgA}`, { name: 'Acme Inc' }).expect(200);
    });

    it('blocks privilege escalation and protects the last owner', async () => {
      const admin = await login('admin@example.test');
      const adminId = ((await as(admin).get('/v1/me').expect(200)).body as { user: { id: string } })
        .user.id;

      const grant = await as(admin)
        .post(`/v1/organizations/${orgA}/members`, { email: 'bob@example.test', role: 'owner' })
        .expect(403);
      expect(grant.body).toMatchObject({ code: 'cannot_grant_owner' });

      const self = await as(admin)
        .patch(`/v1/organizations/${orgA}/members/${adminId}`, { role: 'owner' })
        .expect(403);
      expect(self.body).toMatchObject({ code: 'cannot_change_own_role' });

      const demoteOwner = await as(admin)
        .patch(`/v1/organizations/${orgA}/members/${aliceId}`, { role: 'viewer' })
        .expect(403);
      expect(demoteOwner.body).toMatchObject({ code: 'cannot_modify_owner' });
      await as(admin).delete(`/v1/organizations/${orgA}/members/${aliceId}`).expect(403);

      const leave = await as(alice)
        .delete(`/v1/organizations/${orgA}/members/${aliceId}`)
        .expect(409);
      expect(leave.body).toMatchObject({ code: 'last_owner' });

      // An owner can promote the admin, after which alice is no longer last.
      await as(alice)
        .patch(`/v1/organizations/${orgA}/members/${adminId}`, { role: 'owner' })
        .expect(200);
      await as(admin)
        .patch(`/v1/organizations/${orgA}/members/${adminId}`, { role: 'admin' })
        .expect(403);
      await as(alice)
        .patch(`/v1/organizations/${orgA}/members/${adminId}`, { role: 'admin' })
        .expect(200);
    });

    it('takes effect immediately when a member is removed', async () => {
      const viewer = await login('viewer@example.test');
      const viewerId = (
        (await as(viewer).get('/v1/me').expect(200)).body as { user: { id: string } }
      ).user.id;
      await as(viewer).get(`/v1/applications/${appA}`).expect(200);
      await as(alice).delete(`/v1/organizations/${orgA}/members/${viewerId}`).expect(204);
      await as(viewer).get(`/v1/applications/${appA}`).expect(404);
    });

    it('creates pending accounts that activate exactly once', async () => {
      const added = await as(alice)
        .post(`/v1/organizations/${orgA}/members`, {
          email: 'New.Person@Example.test',
          role: 'publisher',
          displayName: 'New Person',
        })
        .expect(201);
      const body = added.body as {
        member: { email: string; status: string };
        activationToken?: string;
      };
      expect(body.member).toMatchObject({ email: 'new.person@example.test', status: 'pending' });
      const token = body.activationToken;
      expect(token).toBeDefined();

      await request(server)
        .post('/v1/auth/login')
        .send({ email: 'new.person@example.test', password: PASSWORD })
        .expect(401);
      await request(server)
        .post('/v1/auth/activate')
        .send({ activationToken: token, password: 'short' })
        .expect(400);
      await request(server)
        .post('/v1/auth/activate')
        .send({ activationToken: token, password: PASSWORD })
        .expect(204);
      await request(server)
        .post('/v1/auth/activate')
        .send({ activationToken: token, password: PASSWORD })
        .expect(401);
      await login('new.person@example.test');

      const again = await as(alice)
        .post(`/v1/organizations/${orgA}/members`, {
          email: 'new.person@example.test',
          role: 'viewer',
        })
        .expect(409);
      expect(again.body).toMatchObject({ code: 'already_member' });
    });

    it('expires unused activation tokens', async () => {
      const added = await as(alice)
        .post(`/v1/organizations/${orgA}/members`, { email: 'late@example.test', role: 'viewer' })
        .expect(201);
      const token = (added.body as { activationToken: string }).activationToken;
      clock.advance(8 * 24 * 60 * 60 * 1000);
      await request(server)
        .post('/v1/auth/activate')
        .send({ activationToken: token, password: PASSWORD })
        .expect(401);
    });

    it('reissues activation tokens for pending members only, replacing the old one', async () => {
      const added = await as(alice)
        .post(`/v1/organizations/${orgA}/members`, { email: 'slow@example.test', role: 'analyst' })
        .expect(201);
      const first = added.body as {
        member: { userId: string; activationExpiresAt: string | null };
        activationToken: string;
        activationExpiresAt: string;
      };
      expect(first.member.activationExpiresAt).toBe(first.activationExpiresAt);
      const userId = first.member.userId;
      const reissuePath = `/v1/organizations/${orgA}/members/${userId}/activation-token`;

      // The first token expires unused; a new one is issued with a fresh 7-day window.
      clock.advance(8 * 24 * 60 * 60 * 1000);
      // Sessions from before the jump have expired; sign in again at the new time.
      const owner = await login('alice@example.test');
      await request(server)
        .post('/v1/auth/activate')
        .send({ activationToken: first.activationToken, password: PASSWORD })
        .expect(401);
      const second = (await as(owner).post(reissuePath).expect(201)).body as {
        member: { status: string; activationExpiresAt: string };
        activationToken: string;
        activationExpiresAt: string;
      };
      expect(second.activationToken).not.toBe(first.activationToken);
      expect(second.member).toMatchObject({
        status: 'pending',
        activationExpiresAt: second.activationExpiresAt,
      });
      // A fresh 7-day window from the reissue (the test clock keeps running).
      const window = new Date(second.activationExpiresAt).getTime() - clock.now().getTime();
      expect(Math.abs(window - 7 * 24 * 60 * 60 * 1000)).toBeLessThan(60_000);

      // Reissuing again replaces the second token before it expires.
      const third = (await as(owner).post(reissuePath).expect(201)).body as {
        activationToken: string;
      };
      await request(server)
        .post('/v1/auth/activate')
        .send({ activationToken: second.activationToken, password: PASSWORD })
        .expect(401);

      // Only owners and admins, and only owners for a pending owner.
      const publisher = await login('publisher@example.test');
      const denied = await as(publisher).post(reissuePath).expect(403);
      expect(denied.body).toMatchObject({ code: 'insufficient_permission' });
      await as(owner)
        .patch(`/v1/organizations/${orgA}/members/${userId}`, { role: 'owner' })
        .expect(200);
      const admin = await login('admin@example.test');
      const ownerTarget = await as(admin).post(reissuePath).expect(403);
      expect(ownerTarget.body).toMatchObject({ code: 'cannot_modify_owner' });
      await as(owner)
        .patch(`/v1/organizations/${orgA}/members/${userId}`, { role: 'analyst' })
        .expect(200);

      const listed = await as(owner).get(`/v1/organizations/${orgA}/members?limit=100`).expect(200);
      const pending = (
        listed.body as { items: { userId: string; activationExpiresAt: string | null }[] }
      ).items.find((member) => member.userId === userId);
      expect(pending?.activationExpiresAt).not.toBeNull();

      await request(server)
        .post('/v1/auth/activate')
        .send({ activationToken: third.activationToken, password: PASSWORD })
        .expect(204);
      const active = await as(owner).post(reissuePath).expect(409);
      expect(active.body).toMatchObject({ code: 'not_pending' });
      const after = await as(owner).get(`/v1/organizations/${orgA}/members?limit=100`).expect(200);
      expect(
        (
          after.body as { items: { userId: string; activationExpiresAt: string | null }[] }
        ).items.find((member) => member.userId === userId)?.activationExpiresAt,
      ).toBeNull();

      await as(owner)
        .post(`/v1/organizations/${orgA}/members/${aliceId}/activation-token`)
        .expect(409);
    });

    it('never reissues the token of a pending account shared with another tenant', async () => {
      const added = await as(alice)
        .post(`/v1/organizations/${orgA}/members`, { email: 'shared@example.test', role: 'viewer' })
        .expect(201);
      const userId = (added.body as { member: { userId: string } }).member.userId;
      // Email is off, so A saw the token: B cannot add the account at all (ADR 0022).
      const unproven = await as(bob)
        .post(`/v1/organizations/${orgB}/members`, { email: 'shared@example.test', role: 'admin' })
        .expect(409);
      expect(unproven.body).toMatchObject({ code: 'account_unverified' });

      // Had the token only been emailed, B could add the pending account; it gets no token.
      await dataSource.query(`UPDATE users SET activation_token_disclosed = false WHERE id = $1`, [
        userId,
      ]);
      const inB = await as(bob)
        .post(`/v1/organizations/${orgB}/members`, { email: 'shared@example.test', role: 'admin' })
        .expect(201);
      expect(inB.body).not.toHaveProperty('activationToken');

      // A token from B would take over the account and its membership in A, and vice versa.
      for (const [session, org] of [
        [bob, orgB],
        [alice, orgA],
      ] as const) {
        const refused = await as(session)
          .post(`/v1/organizations/${org}/members/${userId}/activation-token`)
          .expect(409);
        expect(refused.body).toMatchObject({ code: 'pending_account_shared' });
        expect(refused.body).not.toHaveProperty('activationToken');
      }

      // Once B removes it, A (where it was created) can issue a new token again.
      await as(bob).delete(`/v1/organizations/${orgB}/members/${userId}`).expect(204);
      await as(alice)
        .post(`/v1/organizations/${orgA}/members/${userId}/activation-token`)
        .expect(201);
    });

    it('issues scoped API keys whose secret is shown once and verifies them', async () => {
      const created = await as(alice)
        .post(`/v1/applications/${appA}/api-keys`, {
          name: 'publisher-ci',
          scopes: ['releases.read', 'releases.publish'],
          expiresInDays: 7,
        })
        .expect(201);
      const { apiKey, secret } = created.body as { apiKey: { id: string }; secret: string };
      expect(secret).toMatch(/^shm_[0-9a-f]{32}_[A-Za-z0-9_-]{43}$/);

      const listed = await as(alice).get(`/v1/applications/${appA}/api-keys`).expect(200);
      expect(JSON.stringify(listed.body)).not.toContain(secret.slice(-43));

      const keys = app.get(ApiKeysService);
      const principal = await keys.verify(secret);
      expect(principal).toEqual({
        kind: 'api_key',
        apiKeyId: apiKey.id,
        organizationId: orgA,
        applicationId: appA,
        scopes: ['releases.read', 'releases.publish'],
      });
      const tampered = `${secret.slice(0, -1)}${secret.endsWith('A') ? 'B' : 'A'}`;
      expect(await keys.verify(tampered)).toBeNull();

      // API keys cannot use administrative routes, even within their tenant.
      const denied = await harness.as(secret).get(`/v1/applications/${appA}`).expect(403);
      expect(denied.body).toMatchObject({ code: 'user_credentials_required' });

      clock.advance(8 * 24 * 60 * 60 * 1000);
      expect(await keys.verify(secret)).toBeNull();
      await harness.as(secret).get('/v1/me').expect(401);
      clock.reset();

      const revoked = await as(alice).post(`/v1/api-keys/${apiKey.id}/revoke`).expect(200);
      expect((revoked.body as { revokedAt: string | null }).revokedAt).not.toBeNull();
      expect(await keys.verify(secret)).toBeNull();
      await as(alice).post(`/v1/api-keys/${apiKey.id}/revoke`).expect(200);
    });

    it('paginates lists with an opaque cursor', async () => {
      for (const slug of ['p1', 'p2', 'p3']) {
        await as(alice).post(`/v1/applications/${appA}/channels`, { slug, name: slug }).expect(201);
      }
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const path: string = `/v1/applications/${appA}/channels?limit=2${
          cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''
        }`;
        const page = await as(alice).get(path).expect(200);
        const body = page.body as { items: { slug: string }[]; nextCursor: string | null };
        expect(body.items.length).toBeLessThanOrEqual(2);
        seen.push(...body.items.map((item) => item.slug));
        cursor = body.nextCursor;
      } while (cursor);
      expect(seen).toEqual(['stable', 'beta', 'p1', 'p2', 'p3']);

      await as(alice).get(`/v1/applications/${appA}/channels?cursor=garbage`).expect(400);
    });

    it('records privileged mutations in the audit log without secrets', async () => {
      const response = await as(alice).get(`/v1/organizations/${orgA}/audit?limit=100`).expect(200);
      const entries = (response.body as { items: { action: string; requestId: string | null }[] })
        .items;
      const actions = new Set(entries.map((entry) => entry.action));
      for (const action of [
        'organization.created',
        'organization.updated',
        'application.created',
        'channel.created',
        'api_key.created',
        'api_key.revoked',
        'member.added',
        'member.role_changed',
        'member.removed',
        'member.activation_reissued',
      ]) {
        expect(actions).toContain(action);
      }
      expect(entries.every((entry) => typeof entry.requestId === 'string')).toBe(true);
      expect(JSON.stringify(response.body)).not.toMatch(/shm_|password|activationToken/i);
    });
  });

  describe('initial owner bootstrap', () => {
    it('succeeds once and is disabled afterwards', async () => {
      const hash = (value: string) => hasher.hash(value);
      const input = {
        email: 'root@example.test',
        displayName: 'Root',
        password: PASSWORD,
        organizationSlug: 'first-org',
        organizationName: 'First Org',
      };
      await expect(
        bootstrapOwner(dataSource, hash, { ...input, password: 'short' }),
      ).rejects.toThrow(BootstrapError);
      const result = await bootstrapOwner(dataSource, hash, input);
      const session = await login('root@example.test');
      const me = await as(session).get('/v1/me').expect(200);
      expect(
        (me.body as { memberships: { organizationId: string; role: string }[] }).memberships,
      ).toEqual([
        expect.objectContaining({ organizationId: result.organizationId, role: 'owner' }),
      ]);

      await expect(
        bootstrapOwner(dataSource, hash, {
          ...input,
          email: 'second@example.test',
          organizationSlug: 'second-org',
        }),
      ).rejects.toMatchObject({ reason: 'already_completed' });
    });
  });
});
