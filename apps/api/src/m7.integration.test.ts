import { randomUUID } from 'node:crypto';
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
const QUOTA = 10;

/** API additions that back the full dashboard (HANDOVER §12). */
describeIntegration('dashboard support: audit and installation filters (HTTP + PostgreSQL)', () => {
  let harness: Harness;
  let owner: Session;
  let orgId: string;
  let appId: string;
  let stable: string;
  let beta: string;

  async function register(
    version: string,
    platform = 'windows',
    channel?: string,
    application = appId,
  ): Promise<string> {
    const target =
      platform === 'macos'
        ? { platform: 'macos', arch: 'aarch64', packageType: 'dmg' }
        : { platform: 'windows', arch: 'x86_64', packageType: 'msi' };
    const response = await request(harness.server)
      .post('/v1/client/installations')
      .send({
        applicationId: application,
        ...target,
        currentVersion: version,
        ...(channel ? { channel } : {}),
      })
      .expect(201);
    return (response.body as { credential: string }).credential;
  }

  beforeAll(async () => {
    harness = await startHarness(
      testConfig({ UPDATE_REPORT_QUOTA_PER_APPLICATION_PER_DAY: QUOTA }),
    );
    await harness.createUser('owner@example.test');
    owner = await harness.login('owner@example.test');
    orgId = (
      (
        await harness
          .as(owner)
          .post('/v1/organizations', { slug: 'acme', name: 'Acme' })
          .expect(201)
      ).body as { id: string }
    ).id;
    const app = (
      await harness
        .as(owner)
        .post(`/v1/organizations/${orgId}/applications`, { slug: 'desk', name: 'Desk' })
        .expect(201)
    ).body as {
      id: string;
      defaultChannelId: string;
    };
    appId = app.id;
    stable = app.defaultChannelId;
    beta = (
      (
        await harness
          .as(owner)
          .post(`/v1/applications/${appId}/channels`, {
            slug: 'beta',
            name: 'Beta',
            visibility: 'public',
          })
          .expect(201)
      ).body as { id: string }
    ).id;
    await harness
      .as(owner)
      .post(`/v1/applications/${appId}/api-keys`, {
        name: 'ci',
        scopes: ['releases.read'],
        expiresInDays: 1,
      })
      .expect(201);
    await register('1.0.0');
    await register('1.0.0', 'macos');
    await register('2.0.0', 'windows', 'beta');
  }, 60_000);

  afterAll(async () => {
    await harness?.close();
  });

  it('filters the audit log by action, actor and resource', async () => {
    const audit = (query: string) =>
      harness.as(owner).get(`/v1/organizations/${orgId}/audit?limit=100${query}`);
    const actions = async (query: string) =>
      (
        (await audit(query).expect(200)).body as {
          items: { action: string; resourceType: string; resourceId: string | null }[];
        }
      ).items;

    const keys = await actions('&action=api_key.created');
    expect(keys).toHaveLength(1);
    expect(keys[0]?.resourceType).toBe('api_key');

    const channels = await actions('&resourceType=channel');
    expect(channels.map((e) => e.action)).toEqual(['channel.created']);
    expect(await actions(`&resourceId=${beta}`)).toHaveLength(1);
    expect((await actions('&actorType=user')).length).toBeGreaterThanOrEqual(4);
    expect(await actions('&actorType=system')).toEqual([]);
    expect(await actions('&action=api_key.created&resourceType=channel')).toEqual([]);

    for (const bad of ['&action=DROP TABLE', '&actorType=robot', '&resourceId=nope']) {
      await audit(bad).expect(400);
    }
  });

  it('filters installations by platform, version and channel', async () => {
    const list = async (query: string) =>
      (
        (
          await harness
            .as(owner)
            .get(`/v1/applications/${appId}/installations?limit=100${query}`)
            .expect(200)
        ).body as {
          items: { id: string; platform: string; currentVersion: string; channelId: string }[];
        }
      ).items;
    expect(await list('')).toHaveLength(3);
    expect((await list('&platform=macos')).map((i) => i.platform)).toEqual(['macos']);
    expect((await list('&version=1.0.0')).length).toBe(2);
    expect((await list(`&channelId=${beta}`)).map((i) => i.currentVersion)).toEqual(['2.0.0']);
    expect(await list(`&channelId=${stable}&version=2.0.0`)).toEqual([]);

    // By ID: exactly that installation, and only within this application.
    const [first] = await list('&platform=macos');
    expect((await list(`&id=${first?.id ?? ''}`)).map((i) => i.id)).toEqual([first?.id]);
    expect(await list(`&id=${first?.id ?? ''}&platform=windows`)).toEqual([]);
    const other = (
      (
        await harness
          .as(owner)
          .post(`/v1/organizations/${orgId}/applications`, { slug: 'tool', name: 'Tool' })
          .expect(201)
      ).body as { id: string }
    ).id;
    await register('1.0.0', 'windows', undefined, other);
    const foreign = (
      (await harness.as(owner).get(`/v1/applications/${other}/installations`).expect(200)).body as {
        items: { id: string }[];
      }
    ).items[0]?.id;
    expect(foreign).toBeDefined();
    expect(await list(`&id=${foreign ?? ''}`)).toEqual([]);
    await harness
      .as(owner)
      .get(`/v1/applications/${appId}/installations?id=not-a-uuid`)
      .expect(400);
    await harness
      .as(owner)
      .get(`/v1/applications/${appId}/installations?platform=android`)
      .expect(400);
  });

  describe('self-service account security', () => {
    const NEW_PASSWORD = 'a completely different passphrase';
    const me = (session: Session | string) => harness.as(session).get('/v1/me');

    it('changes the password only with the current one and signs out other sessions', async () => {
      await harness.createUser('rotate@example.test');
      const current = await harness.login('rotate@example.test');
      const laptop = await harness.login('rotate@example.test');
      const phone = await harness.login('rotate@example.test');
      const change = (body: object) => harness.as(current).post('/v1/me/password', body);

      const wrong = await change({ currentPassword: 'not my password', newPassword: NEW_PASSWORD });
      expect(wrong.status).toBe(403);
      expect((wrong.body as { code: string }).code).toBe('invalid_current_password');
      await change({ currentPassword: PASSWORD, newPassword: PASSWORD }).expect(422);
      await change({ currentPassword: PASSWORD, newPassword: 'short' }).expect(400);
      await change({ newPassword: NEW_PASSWORD }).expect(400);
      // Nothing above changed anything: every session still works.
      await me(laptop).expect(200);

      const done = await change({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD }).expect(
        200,
      );
      expect(done.body).toEqual({ revokedSessions: 2 });

      await me(current).expect(200);
      for (const other of [laptop, phone]) {
        await me(other).expect(401);
        await request(harness.server)
          .post('/v1/auth/refresh')
          .send({ refreshToken: other.refreshToken })
          .expect(401);
      }
      await request(harness.server)
        .post('/v1/auth/login')
        .send({ email: 'rotate@example.test', password: PASSWORD })
        .expect(401);
      await harness.login('rotate@example.test', NEW_PASSWORD);
    });

    it('rate-limits guesses of the current password per user', async () => {
      await harness.createUser('guess@example.test');
      const session = await harness.login('guess@example.test');
      const statuses: number[] = [];
      for (let i = 0; i < 6; i += 1) {
        const response = await harness
          .as(session)
          .post('/v1/me/password', { currentPassword: `guess-${i}`, newPassword: NEW_PASSWORD });
        statuses.push(response.status);
      }
      expect(statuses).toEqual([403, 403, 403, 403, 403, 429]);
      // Even the right password is refused while limited, so guessing cannot continue.
      await harness
        .as(session)
        .post('/v1/me/password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD })
        .expect(429);
    });

    it('signs out every other session of the caller only', async () => {
      await harness.createUser('elsewhere@example.test');
      const current = await harness.login('elsewhere@example.test');
      const other = await harness.login('elsewhere@example.test');
      const bystander = await harness.login('owner@example.test');

      const first = await harness.as(current).post('/v1/me/sessions/revoke-others', {}).expect(200);
      expect(first.body).toEqual({ revokedSessions: 1 });
      await me(current).expect(200);
      await me(other).expect(401);
      await me(bystander).expect(200);
      const again = await harness.as(current).post('/v1/me/sessions/revoke-others', {}).expect(200);
      expect(again.body).toEqual({ revokedSessions: 0 });
    });

    it('rejects API keys and anonymous callers', async () => {
      const key = (
        (
          await harness
            .as(owner)
            .post(`/v1/applications/${appId}/api-keys`, {
              name: 'ci',
              scopes: ['releases.read'],
              expiresInDays: 30,
            })
            .expect(201)
        ).body as { secret: string }
      ).secret;
      await harness
        .as(key)
        .post('/v1/me/password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD })
        .expect(403);
      await harness.as(key).post('/v1/me/sessions/revoke-others', {}).expect(403);
      await request(harness.server).post('/v1/me/sessions/revoke-others').expect(401);
      await request(harness.server)
        .post('/v1/me/password')
        .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD })
        .expect(401);
    });
  });

  describe('per-application update report quota', () => {
    const reports = (count: number, extra: object = {}) =>
      Array.from({ length: count }, () => ({
        attemptId: randomUUID(),
        state: 'update.download.started',
        occurredAt: new Date().toISOString(),
        appVersion: '1.0.0',
        ...extra,
      }));
    const send = (credential: string, batch: object[]) =>
      harness
        .as(credential)
        .post('/v1/client/update-attempts', { sdkVersion: '0.1.0', reports: batch });
    const stored = async (application: string) =>
      Number(
        (
          await harness.dataSource.query<{ count: string }[]>(
            'SELECT count(*) FROM update_attempt_reports WHERE application_id = $1',
            [application],
          )
        )[0]?.count,
      );

    it('caps valid reports per application across installations, not per installation', async () => {
      const first = await register('1.0.0');
      const second = await register('1.0.0');
      await send(first, reports(6)).expect(200);
      await send(second, reports(QUOTA - 6)).expect(200);

      const refused = await send(second, reports(1)).expect(429);
      expect(refused.body).toMatchObject({ code: 'report_quota_exceeded' });
      // A batch that would cross the quota is refused whole and stores nothing.
      await send(first, reports(3)).expect(429);
      expect(await stored(appId)).toBe(QUOTA);

      // Invalid reports are rejected individually and never charged.
      const invalid = await send(first, reports(2, { releaseId: randomUUID() })).expect(200);
      expect(invalid.body).toMatchObject({
        accepted: 0,
        rejected: [{ code: 'unknown_release' }, { code: 'unknown_release' }],
      });

      // Another application of the same organization has its own quota.
      const otherApp = (
        (
          await harness
            .as(owner)
            .post(`/v1/organizations/${orgId}/applications`, { slug: 'other', name: 'Other' })
            .expect(201)
        ).body as { id: string }
      ).id;
      const other = await register('1.0.0', 'windows', undefined, otherApp);
      await send(other, reports(QUOTA)).expect(200);
      expect(await stored(otherApp)).toBe(QUOTA);
    });
  });
});
