import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { BucketAlreadyOwnedByYou, CreateBucketCommand } from '@aws-sdk/client-s3';
import {
  alertExpiringApiKeys,
  alertFailingWebhooks,
  alertRecipients,
  fanOutAlerts,
} from '@shipmap/database';
import { canonicalJson, decodePublicKey, signingKeyId } from '@shipmap/domain';
import request from 'supertest';
import { createS3Client } from './s3-client';
import {
  TEST_DATABASE_URL,
  TEST_S3,
  startHarness,
  testConfig,
  type Harness,
  type Session,
} from './test-support/integration-harness';

const enabled = TEST_DATABASE_URL !== '' && TEST_S3.endpoint !== '';
const describeIntegration = enabled ? describe : describe.skip;
const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
const PUBLIC_URL = 'https://shipmap.example.test';
const mail = { publicUrl: PUBLIC_URL };
const day = 86_400_000;

interface Queued {
  kind: string;
  recipient: string;
  subject: string;
  body_text: string;
}

interface Settings {
  email: string;
  emailEnabled: boolean;
  alerts: { alert: string; enabled: boolean; default: boolean }[];
}

/** ADR 0012 §4: email alerts, chosen per member and application, sent by the worker. */
describeIntegration('Email alerts (HTTP + PostgreSQL + S3)', () => {
  let harness: Harness;
  let owner: Session;
  let admin: Session;
  let viewer: Session;
  let stranger: Session;
  let orgId: string;
  let appId: string;
  let stable: string;
  let ciKey: string;
  let viewerId: string;
  let adminId: string;
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const publicKeyB64 = publicKey.export({ format: 'jwk' }).x ?? '';
  const raw = decodePublicKey(publicKeyB64);
  if (!raw) {
    throw new Error('test key does not decode');
  }
  const keyId = signingKeyId(raw);

  const seen = new Set<string>();
  /** Alert and test emails queued since the last call. */
  const fresh = async (): Promise<Queued[]> => {
    const rows = await harness.dataSource.query<(Queued & { id: string })[]>(
      `SELECT id, kind, recipient, subject, body_text FROM email_messages
        WHERE kind IN ('alert', 'test') ORDER BY recipient, created_at, id`,
    );
    const added = rows.filter((row) => !seen.has(row.id));
    for (const row of added) seen.add(row.id);
    return added.map(({ id: _id, ...email }) => email);
  };
  /** Runs the worker's alert fan-out and returns what it queued. */
  const fanOut = async (alerts: typeof mail | null = mail): Promise<Queued[]> => {
    await fanOutAlerts(harness.dataSource, new Date(), alerts);
    return fresh();
  };
  const settings = async (session: Session): Promise<Settings> =>
    (await harness.as(session).get(`/v1/applications/${appId}/notifications`).expect(200))
      .body as Settings;
  const choose = (session: Session, alert: string, value: boolean) =>
    harness.as(session).put(`/v1/applications/${appId}/notifications/${alert}`, { enabled: value });

  async function publish(version: string): Promise<string> {
    const ci = harness.as(ciKey);
    const releaseId = (
      (await ci.post(`/v1/applications/${appId}/releases`, { version }).expect(201)).body as {
        id: string;
      }
    ).id;
    const bytes = Buffer.from(`installer ${version}`);
    const prepared = (
      await ci
        .post(`/v1/releases/${releaseId}/artifacts/uploads`, {
          platform: 'windows',
          arch: 'x86_64',
          packageType: 'msi',
          size: bytes.length,
          sha256: sha256(bytes),
        })
        .expect(201)
    ).body as { artifact: { id: string }; upload: { url: string } };
    expect((await fetch(prepared.upload.url, { method: 'PUT', body: bytes })).status).toBe(200);
    await ci.post(`/v1/artifacts/${prepared.artifact.id}/finalize`).expect(202);
    await harness.verifyArtifacts();
    const manifest = Buffer.from(
      canonicalJson({
        schema: 'shipmap.manifest.v1',
        applicationId: appId,
        releaseId,
        version,
        issuedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
        artifacts: [
          {
            platform: 'windows',
            arch: 'x86_64',
            packageType: 'msi',
            size: bytes.length,
            sha256: sha256(bytes),
          },
        ],
      }),
    );
    await ci
      .post(`/v1/releases/${releaseId}/publish`, {
        manifest: manifest.toString('base64url'),
        signature: sign(null, manifest, privateKey).toString('base64url'),
        keyId,
      })
      .expect(200);
    return releaseId;
  }

  async function member(email: string, name: string, role: string) {
    const id = await harness.createUser(email, name);
    await harness.as(owner).post(`/v1/organizations/${orgId}/members`, { email, role }).expect(201);
    return { id, session: await harness.login(email) };
  }

  beforeAll(async () => {
    const s3 = createS3Client(testConfig());
    try {
      await s3.send(new CreateBucketCommand({ Bucket: TEST_S3.bucket }));
    } catch (error) {
      if (
        !(error instanceof BucketAlreadyOwnedByYou) &&
        !(error instanceof Error && error.name === 'BucketAlreadyExists')
      ) {
        throw error;
      }
    } finally {
      s3.destroy();
    }
    harness = await startHarness(
      testConfig({
        SMTP_URL: 'smtp://127.0.0.1:1025',
        MAIL_FROM: 'Shipmap <shipmap@example.test>',
        PUBLIC_URL,
        WEBHOOK_ALLOW_PRIVATE_TARGETS: true,
        WEBHOOK_ALLOW_INSECURE_HTTP: true,
      }),
    );
    await harness.createUser('owner@example.test', 'Dana Owner');
    owner = await harness.login('owner@example.test');
    await harness.createUser('stranger@example.test');
    stranger = await harness.login('stranger@example.test');
    await harness
      .as(stranger)
      .post('/v1/organizations', { slug: 'other', name: 'Other' })
      .expect(201);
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
    ).body as { id: string; defaultChannelId: string };
    appId = app.id;
    stable = app.defaultChannelId;
    await harness
      .as(owner)
      .post(`/v1/applications/${appId}/signing-keys`, { name: 'k', publicKey: publicKeyB64 })
      .expect(201);
    ciKey = (
      (
        await harness
          .as(owner)
          .post(`/v1/applications/${appId}/api-keys`, {
            name: 'CI publish',
            scopes: ['releases.read', 'releases.write', 'releases.publish'],
            expiresInDays: 30,
          })
          .expect(201)
      ).body as { secret: string }
    ).secret;
    ({ id: adminId, session: admin } = await member('adam@example.test', 'Adam Admin', 'admin'));
    ({ id: viewerId, session: viewer } = await member('maria@example.test', 'Maria', 'viewer'));
    // Nothing from the setup (members added, keys created) is an alert.
    await fanOut();
  }, 60_000);

  afterAll(async () => {
    await harness?.close();
  });

  describe('settings', () => {
    it('starts owners and admins on pauses and operations alerts, others on nothing', async () => {
      const own = await settings(owner);
      expect(own).toMatchObject({ email: 'owner@example.test', emailEnabled: true });
      expect(own.alerts.filter((item) => item.enabled).map((item) => item.alert)).toEqual([
        'rollout.paused',
        'api_key.expiring',
        'webhook.failing',
        'channel_head.expiring',
      ]);
      expect((await settings(admin)).alerts.filter((item) => item.default)).toHaveLength(4);
      const seen = await settings(viewer);
      expect(seen.alerts.map((item) => item.alert)).toEqual([
        'rollout.paused',
        'rollout.completed',
        'rollout.stopped',
        'rollout.started',
        'release.revoked',
        'release.published',
        'channel_head.expiring',
      ]);
      expect(seen.alerts.some((item) => item.enabled || item.default)).toBe(false);
    });

    it('saves only alerts the role may get and only for the caller', async () => {
      await choose(viewer, 'release.published', true).expect(204);
      await choose(viewer, 'rollout.stopped', true).expect(204);
      await choose(viewer, 'release.revoked', true).expect(204);
      const forbidden = await choose(viewer, 'api_key.expiring', true).expect(403);
      expect(forbidden.body).toMatchObject({ code: 'insufficient_permission' });
      await choose(viewer, 'rollout.advanced', true).expect(404);
      await harness
        .as(viewer)
        .put(`/v1/applications/${appId}/notifications/rollout.paused`, { enabled: 'yes' })
        .expect(400);
      const seen = await settings(viewer);
      expect(seen.alerts.filter((item) => item.enabled).map((item) => item.alert)).toEqual([
        'rollout.stopped',
        'release.revoked',
        'release.published',
      ]);
      // The owner's own choices did not change.
      expect((await settings(owner)).alerts.find((a) => a.alert === 'release.published')).toEqual({
        alert: 'release.published',
        enabled: false,
        default: false,
      });
    });

    it('needs a user session and stays inside the tenant', async () => {
      const denied = await harness
        .as(ciKey)
        .get(`/v1/applications/${appId}/notifications`)
        .expect(403);
      expect(denied.body).toMatchObject({ code: 'user_credentials_required' });

      // Cross-tenant probes: another tenant's application is 404 on every route.
      const probes: [string, string, object?][] = [
        ['get', `/v1/applications/${appId}/notifications`],
        ['put', `/v1/applications/${appId}/notifications/rollout.paused`, { enabled: true }],
        ['post', `/v1/applications/${appId}/notifications/test`],
        ['get', `/v1/applications/${randomUUID()}/notifications`],
      ];
      for (const [method, path, body] of probes) {
        const as = harness.as(stranger);
        const call =
          method === 'get'
            ? as.get(path)
            : method === 'put'
              ? as.put(path, body)
              : as.post(path, body);
        await call.expect(404);
      }
    });

    it('queues one test email a minute to the caller only', async () => {
      await fresh();
      await harness.as(viewer).post(`/v1/applications/${appId}/notifications/test`).expect(202);
      const again = await harness
        .as(viewer)
        .post(`/v1/applications/${appId}/notifications/test`)
        .expect(429);
      expect(again.body).toMatchObject({ code: 'rate_limited' });
      const [test, ...rest] = await fresh();
      expect(rest).toHaveLength(0);
      expect(test).toMatchObject({
        kind: 'test',
        recipient: 'maria@example.test',
        subject: 'Shipmap test email',
      });
      expect(test?.body_text).toContain(`${PUBLIC_URL}/acme/desk/settings/notifications`);
    });
  });

  describe('fan-out', () => {
    let releaseId: string;
    let rolloutId: string;

    it('emails a published release to members who chose it', async () => {
      releaseId = await publish('1.0.0');
      const emails = await fanOut();
      expect(emails.map((email) => [email.recipient, email.subject])).toEqual([
        ['maria@example.test', '[Desk] Release 1.0.0 published'],
      ]);
      expect(emails[0]?.body_text).toContain('Published by: API key “CI publish”');
      expect(emails[0]?.body_text).toContain(`${PUBLIC_URL}/acme/desk/releases/${releaseId}`);
    });

    it('does not email a member about their own pause, and names who paused', async () => {
      rolloutId = (
        (
          await harness
            .as(owner)
            .post(`/v1/channels/${stable}/rollouts`, { releaseId, percentageBps: 500 })
            .expect(201)
        ).body as { id: string }
      ).id;
      expect(await fanOut()).toEqual([]);
      await harness.as(owner).post(`/v1/rollouts/${rolloutId}/pause`, {}).expect(200);
      const emails = await fanOut();
      expect(emails.map((email) => [email.recipient, email.subject])).toEqual([
        ['adam@example.test', '[Desk] Rollout of 1.0.0 on stable paused by Dana Owner'],
      ]);
      expect(emails[0]?.body_text).toContain('Reached: 5%');
      expect(emails[0]?.body_text).toContain(`${PUBLIC_URL}/acme/desk/channels/stable`);
      await harness.as(owner).post(`/v1/rollouts/${rolloutId}/resume`, {}).expect(200);
      expect(await fanOut()).toEqual([]);
    });

    it('names the incoming webhook that paused a rollout', async () => {
      const hook = (
        await harness
          .as(owner)
          .post(`/v1/applications/${appId}/incoming-webhooks`, {
            name: 'Sentry production',
            eventType: 'crash_spike',
            channelId: stable,
          })
          .expect(201)
      ).body as { token: string };
      await request(harness.server)
        .post(`/v1/hooks/in/${hook.token}`)
        .set('content-type', 'application/json')
        .send('{"crash":"secret stack trace"}')
        .expect(200);
      const emails = await fanOut();
      expect(emails.map((email) => email.recipient)).toEqual([
        'adam@example.test',
        'owner@example.test',
      ]);
      expect(emails[0]?.subject).toBe(
        '[Desk] Rollout of 1.0.0 on stable paused by Sentry production',
      );
      expect(emails[0]?.body_text).not.toContain('stack trace');
    });

    it('reports a revoked release once, with the rollouts it stopped', async () => {
      await harness
        .as(owner)
        .post(`/v1/releases/${releaseId}/revoke`, { reason: 'Crashes on start' })
        .expect(200);
      const emails = await fanOut();
      expect(emails.map((email) => [email.recipient, email.subject])).toEqual([
        ['maria@example.test', '[Desk] Release 1.0.0 revoked'],
      ]);
      expect(emails[0]?.body_text).toContain('Reason: Crashes on start');
      expect(emails[0]?.body_text).toContain('Rollouts: stable: revoked at 5%');
    });

    it('marks events handled without email while email is off', async () => {
      await publish('1.1.0');
      expect(await fanOut(null)).toEqual([]);
      expect(await fanOut()).toEqual([]);
    });
  });

  describe('recipients', () => {
    it('follows role changes and forgets a removed member', async () => {
      expect(
        (await alertRecipients(harness.dataSource.manager, appId, 'webhook.failing')).map(
          (r) => r.email,
        ),
      ).toEqual(['adam@example.test', 'owner@example.test']);
      await harness
        .as(owner)
        .patch(`/v1/organizations/${orgId}/members/${adminId}`, { role: 'viewer' })
        .expect(200);
      expect(
        (await alertRecipients(harness.dataSource.manager, appId, 'webhook.failing')).map(
          (r) => r.email,
        ),
      ).toEqual(['owner@example.test']);

      await harness.as(owner).delete(`/v1/organizations/${orgId}/members/${viewerId}`).expect(204);
      const left = await harness.dataSource.query<unknown[]>(
        `SELECT 1 FROM notification_preferences WHERE user_id = $1`,
        [viewerId],
      );
      expect(left).toHaveLength(0);
      await harness
        .as(owner)
        .patch(`/v1/organizations/${orgId}/members/${adminId}`, { role: 'admin' })
        .expect(200);
    });
  });

  describe('operations', () => {
    it('warns about an expiring API key 7 days ahead and once more when it expires', async () => {
      await harness
        .as(owner)
        .post(`/v1/applications/${appId}/api-keys`, {
          name: 'Nightly',
          scopes: ['releases.read'],
          expiresInDays: 3,
        })
        .expect(201);
      await fresh();
      const now = new Date();
      await alertExpiringApiKeys(harness.dataSource, now, mail);
      const warned = await fresh();
      expect(warned.map((email) => [email.recipient, email.subject])).toEqual([
        ['adam@example.test', '[Desk] API key “Nightly” expires in 3 days'],
        ['owner@example.test', '[Desk] API key “Nightly” expires in 3 days'],
      ]);
      expect(warned[0]?.body_text).not.toMatch(/shm_/);
      expect((await alertExpiringApiKeys(harness.dataSource, now, mail)).events).toBe(0);

      const later = new Date(now.getTime() + 3 * day + 60_000);
      const expired = await alertExpiringApiKeys(harness.dataSource, later, mail);
      expect(expired).toEqual({ events: 1, emails: 2 });
      expect((await alertExpiringApiKeys(harness.dataSource, later, mail)).events).toBe(0);
      // The CI key that expires in 30 days is not due yet.
      expect(
        (await alertExpiringApiKeys(harness.dataSource, new Date(now.getTime() + 2 * day), mail))
          .events,
      ).toBe(0);
    });

    it('emails about a webhook that gave up at most once a day, without its path', async () => {
      const endpoint = (
        await harness
          .as(owner)
          .post(`/v1/applications/${appId}/webhooks`, {
            url: 'http://127.0.0.1:9/services/T0KEN/secret',
            eventTypes: ['rollout.paused'],
          })
          .expect(201)
      ).body as { endpoint: { id: string } };
      const failAt = async (at: Date) =>
        harness.dataSource.query(
          `INSERT INTO webhook_deliveries
             (endpoint_id, application_id, event_id, event_type, payload, status, attempts,
              last_attempt_at, last_status_code, last_error)
           VALUES ($1, $2, $3, 'rollout.paused', '{}', 'failed', 9, $4, 503, 'HTTP 503')`,
          [endpoint.endpoint.id, appId, randomUUID(), at],
        );
      const now = new Date(Date.now() + 60_000);
      await failAt(now);
      await fresh();
      expect(await alertFailingWebhooks(harness.dataSource, now, mail)).toEqual({
        events: 1,
        emails: 2,
      });
      const [first] = await fresh();
      expect(first?.subject).toBe('[Desk] Webhook “http://127.0.0.1:9” gave up on a delivery');
      expect(first?.body_text).not.toContain('T0KEN');

      const soon = new Date(now.getTime() + 3_600_000);
      await failAt(soon);
      expect((await alertFailingWebhooks(harness.dataSource, soon, mail)).events).toBe(0);
      const tomorrow = new Date(now.getTime() + day + 60_000);
      expect((await alertFailingWebhooks(harness.dataSource, tomorrow, mail)).events).toBe(1);
    });
  });
});
