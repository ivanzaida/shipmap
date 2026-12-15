import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { createAppDataSource, UserEntity } from '@shipmap/database';
import type { Server } from 'node:http';
import request from 'supertest';
import type { DataSource } from 'typeorm';
import { ApiKeysService } from './api-keys/api-keys.service';
import { AppModule } from './app.module';
import { configureApp } from './app.setup';
import { PasswordHasher } from './auth/password-hasher';
import { InMemoryRateLimiter, RATE_LIMITER } from './auth/rate-limiter';
import { BootstrapError, bootstrapOwner } from './bootstrap/bootstrap-owner';
import type { ApiEnv } from './config/env';
import { API_CONFIG, CLOCK, DATA_SOURCE, REDIS, type Clock } from './providers';

const databaseUrl = process.env.TEST_DATABASE_URL ?? '';
const describeIntegration = databaseUrl ? describe : describe.skip;

const PASSWORD = 'correct horse battery staple';

class TestClock implements Clock {
  private offsetMs = 0;
  now(): Date {
    return new Date(Date.now() + this.offsetMs);
  }
  advance(ms: number): void {
    this.offsetMs += ms;
  }
  reset(): void {
    this.offsetMs = 0;
  }
}

function testConfig(): ApiEnv {
  return {
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: 0,
    DATABASE_URL: databaseUrl,
    REDIS_URL: 'redis://127.0.0.1:6379',
    S3_ENDPOINT: 'http://127.0.0.1:9000',
    S3_REGION: 'us-east-1',
    S3_BUCKET: 'unused',
    S3_ACCESS_KEY_ID: 'unused',
    S3_SECRET_ACCESS_KEY: 'unused',
    S3_FORCE_PATH_STYLE: true,
    CORS_ORIGINS: [],
    JWT_ACCESS_SECRET: 'integration-test-access-secret-0123456789',
    ACCESS_TOKEN_TTL_SECONDS: 900,
    REFRESH_TOKEN_TTL_SECONDS: 3600,
    SESSION_MAX_AGE_SECONDS: 86400,
    LOGIN_RATE_LIMIT_ATTEMPTS: 5,
    LOGIN_RATE_LIMIT_WINDOW_SECONDS: 900,
  };
}

/** Redis stand-in: the API only uses Redis for readiness and rate limiting. */
const fakeRedis = {
  status: 'ready',
  connect: () => Promise.resolve(),
  quit: () => Promise.resolve('OK'),
  disconnect: () => undefined,
  ping: () => Promise.resolve('PONG'),
};

async function resetDatabase(): Promise<void> {
  const name = new URL(databaseUrl).pathname.replace(/^\//, '');
  if (!/test/i.test(name)) {
    throw new Error(
      `Refusing to reset database "${name}": TEST_DATABASE_URL must name a scratch database containing "test"`,
    );
  }
  const dataSource = createAppDataSource(databaseUrl);
  await dataSource.initialize();
  try {
    await dataSource.query('DROP SCHEMA public CASCADE');
    await dataSource.query('CREATE SCHEMA public');
    await dataSource.runMigrations();
  } finally {
    await dataSource.destroy();
  }
}

interface Session {
  accessToken: string;
  refreshToken: string;
}

describeIntegration('M1 identity, tenancy and access control (HTTP + PostgreSQL)', () => {
  let app: INestApplication;
  let server: Server;
  let dataSource: DataSource;
  let clock: TestClock;
  const hasher = new PasswordHasher();

  async function createUser(email: string, displayName = email): Promise<string> {
    const user = await dataSource.manager.save(
      dataSource.manager.create(UserEntity, {
        emailNormalized: email,
        displayName,
        passwordHash: await hasher.hash(PASSWORD),
        status: 'active',
        activationTokenHash: null,
        activationExpiresAt: null,
      }),
    );
    return user.id;
  }

  async function login(email: string, password = PASSWORD): Promise<Session> {
    const response = await request(server)
      .post('/v1/auth/login')
      .send({ email, password })
      .expect(200);
    const body = response.body as Session;
    return { accessToken: body.accessToken, refreshToken: body.refreshToken };
  }

  function as(session: Session) {
    const auth = { Authorization: `Bearer ${session.accessToken}` };
    return {
      get: (path: string) => request(server).get(path).set(auth),
      post: (path: string, body: object = {}) => request(server).post(path).set(auth).send(body),
      patch: (path: string, body: object = {}) => request(server).patch(path).set(auth).send(body),
      delete: (path: string) => request(server).delete(path).set(auth),
    };
  }

  beforeAll(async () => {
    await resetDatabase();
    clock = new TestClock();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(API_CONFIG)
      .useValue(testConfig())
      .overrideProvider(REDIS)
      .useValue(fakeRedis)
      .overrideProvider(RATE_LIMITER)
      .useValue(new InMemoryRateLimiter())
      .overrideProvider(CLOCK)
      .useValue(clock)
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>({ bodyParser: false });
    configureApp(app, { CORS_ORIGINS: [] });
    await app.init();
    server = app.getHttpServer() as Server;
    dataSource = app.get<DataSource>(DATA_SOURCE);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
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
      const principal = await keys.verify(secret, 'releases.publish');
      expect(principal).toMatchObject({
        kind: 'api_key',
        apiKeyId: apiKey.id,
        organizationId: orgA,
        applicationId: appA,
      });
      expect(await keys.verify(secret, 'releases.write')).toBeNull();
      const tampered = `${secret.slice(0, -1)}${secret.endsWith('A') ? 'B' : 'A'}`;
      expect(await keys.verify(tampered, 'releases.publish')).toBeNull();

      clock.advance(8 * 24 * 60 * 60 * 1000);
      expect(await keys.verify(secret, 'releases.publish')).toBeNull();
      clock.reset();

      const revoked = await as(alice).post(`/v1/api-keys/${apiKey.id}/revoke`).expect(200);
      expect((revoked.body as { revokedAt: string | null }).revokedAt).not.toBeNull();
      expect(await keys.verify(secret, 'releases.publish')).toBeNull();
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
