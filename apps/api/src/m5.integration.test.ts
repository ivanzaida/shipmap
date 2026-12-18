import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { BucketAlreadyOwnedByYou, CreateBucketCommand } from '@aws-sdk/client-s3';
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

const REPORT_LIMIT = 30;
const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
const iso = (date: Date): string => date.toISOString();
const minutesAgo = (minutes: number): string => iso(new Date(Date.now() - minutes * 60_000));

interface Client {
  id: string;
  credential: string;
}

interface UpdateMetricsBody {
  terminalAttempts: number;
  succeeded: number;
  failed: number;
  successRateBps: number | null;
  failureRateBps: number | null;
  pendingAttempts: number;
  overduePendingAttempts: number;
  byRelease: {
    releaseId: string;
    version: string;
    succeeded: number;
    failed: number;
    pending: number;
  }[];
  topErrors: { errorCode: string; attempts: number }[];
  window: { days: number; from: string; to: string };
  filter: { releaseId: string | null; rolloutId: string | null };
  generatedAt: string;
}

describeIntegration('M5 update telemetry and release metrics (HTTP + PostgreSQL + S3)', () => {
  let harness: Harness;
  let owner: Session;
  let orgId: string;
  let appId: string;
  let otherAppId: string;
  let stable: string;
  let ciKey: string;
  let v1: string;
  let v2: string;
  let rollout2: string;
  let otherRelease: string;
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const publicKeyB64 = publicKey.export({ format: 'jwk' }).x ?? '';
  const raw = decodePublicKey(publicKeyB64);
  if (!raw) {
    throw new Error('test key does not decode');
  }
  const keyId = signingKeyId(raw);

  async function register(version = '1.0.0', application = appId): Promise<Client> {
    const response = await request(harness.server)
      .post('/v1/client/installations')
      .send({
        applicationId: application,
        platform: 'windows',
        arch: 'x86_64',
        packageType: 'msi',
        currentVersion: version,
      })
      .expect(201);
    const body = response.body as { installationId: string; credential: string };
    return { id: body.installationId, credential: body.credential };
  }

  const report = (c: Client, reports: object[]) =>
    harness.as(c.credential).post('/v1/client/update-attempts', { sdkVersion: '0.1.0', reports });

  const updates = async (query = ''): Promise<UpdateMetricsBody> =>
    (await harness.as(owner).get(`/v1/applications/${appId}/metrics/updates${query}`).expect(200))
      .body as UpdateMetricsBody;

  async function publish(version: string, application = appId): Promise<string> {
    const releaseId = (
      (
        await harness
          .as(ciKeyFor(application))
          .post(`/v1/applications/${application}/releases`, { version })
          .expect(201)
      ).body as { id: string }
    ).id;
    const bytes = Buffer.from(`installer ${version}`);
    const prepared = (
      await harness
        .as(ciKeyFor(application))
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
    await harness
      .as(ciKeyFor(application))
      .post(`/v1/artifacts/${prepared.artifact.id}/finalize`)
      .expect(202);
    await harness.verifyArtifacts();
    const manifest = Buffer.from(
      canonicalJson({
        schema: 'shipmap.manifest.v1',
        applicationId: application,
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
    await harness
      .as(ciKeyFor(application))
      .post(`/v1/releases/${releaseId}/publish`, {
        manifest: manifest.toString('base64url'),
        signature: sign(null, manifest, privateKey).toString('base64url'),
        keyId,
      })
      .expect(200);
    return releaseId;
  }

  const ciKeys = new Map<string, string>();
  const ciKeyFor = (application: string): string => ciKeys.get(application) ?? ciKey;

  async function setUpApplication(
    slug: string,
  ): Promise<{ id: string; stable: string; key: string }> {
    const app = (
      await harness
        .as(owner)
        .post(`/v1/organizations/${orgId}/applications`, { slug, name: slug })
        .expect(201)
    ).body as {
      id: string;
      defaultChannelId: string;
    };
    await harness
      .as(owner)
      .post(`/v1/applications/${app.id}/signing-keys`, { name: 'k', publicKey: publicKeyB64 })
      .expect(201);
    const key = (
      (
        await harness
          .as(owner)
          .post(`/v1/applications/${app.id}/api-keys`, {
            name: 'ci',
            scopes: ['releases.read', 'releases.write', 'releases.publish'],
            expiresInDays: 1,
          })
          .expect(201)
      ).body as { secret: string }
    ).secret;
    ciKeys.set(app.id, key);
    return { id: app.id, stable: app.defaultChannelId, key };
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
        UPDATE_REPORT_RATE_LIMIT_PER_HOUR: REPORT_LIMIT,
        REGISTRATION_RATE_LIMIT_PER_HOUR: 1000,
      }),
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
    const main = await setUpApplication('desk');
    appId = main.id;
    stable = main.stable;
    ciKey = main.key;
    v1 = await publish('1.0.0');
    v2 = await publish('2.0.0');
    await harness
      .as(ciKey)
      .post(`/v1/channels/${stable}/rollouts`, { releaseId: v1, percentageBps: 10000 })
      .expect(201);
    rollout2 = (
      (
        await harness
          .as(ciKey)
          .post(`/v1/channels/${stable}/rollouts`, { releaseId: v2, percentageBps: 5000 })
          .expect(201)
      ).body as { id: string }
    ).id;
    const other = await setUpApplication('other');
    otherAppId = other.id;
    otherRelease = await publish('9.0.0', otherAppId);
  }, 120_000);

  afterAll(async () => {
    await harness?.close();
  });

  const lifecycle = (
    attemptId: string,
    outcome: 'succeeded' | 'failed' = 'succeeded',
    base = 30,
  ) => [
    {
      attemptId,
      state: 'update.download.started',
      occurredAt: minutesAgo(base),
      appVersion: '1.0.0',
      releaseId: v2,
      rolloutId: rollout2,
    },
    {
      attemptId,
      state: 'update.download.completed',
      occurredAt: minutesAgo(base - 1),
      appVersion: '1.0.0',
      releaseId: v2,
      rolloutId: rollout2,
    },
    {
      attemptId,
      state: 'update.install.started',
      occurredAt: minutesAgo(base - 2),
      appVersion: '1.0.0',
      releaseId: v2,
      rolloutId: rollout2,
    },
    outcome === 'succeeded'
      ? {
          attemptId,
          state: 'update.install.succeeded',
          occurredAt: minutesAgo(base - 3),
          appVersion: '2.0.0',
          releaseId: v2,
          rolloutId: rollout2,
        }
      : {
          attemptId,
          state: 'update.install.failed',
          occurredAt: minutesAgo(base - 3),
          appVersion: '1.0.0',
          releaseId: v2,
          rolloutId: rollout2,
          errorCode: 'msi_1603',
        },
  ];

  describe('ingestion', () => {
    it('stores a lifecycle once and counts its outcome once, whatever the order or repetition', async () => {
      const c = await register();
      const attemptId = randomUUID();
      const reports = lifecycle(attemptId);
      const first = await report(c, [reports[3], reports[1]].filter(Boolean) as object[]).expect(
        200,
      );
      expect(first.body).toMatchObject({
        accepted: 2,
        duplicates: 0,
        rejected: [],
        reportingDisabled: false,
      });
      const second = await report(c, [...reports, ...reports]).expect(200);
      expect(second.body).toMatchObject({ accepted: 2, duplicates: 6 });
      await report(c, reports).expect(200);

      const rows = (await harness.dataSource.query(
        `SELECT last_state, outcome, source_version FROM update_attempts WHERE attempt_id = $1`,
        [attemptId],
      )) as { last_state: string; outcome: string; source_version: string }[];
      expect(rows).toEqual([
        { last_state: 'update.install.succeeded', outcome: 'succeeded', source_version: '1.0.0' },
      ]);
      const metrics = await updates();
      expect(metrics).toMatchObject({
        terminalAttempts: 1,
        succeeded: 1,
        failed: 0,
        successRateBps: 10000,
      });
    });

    it('counts concurrent conflicting terminal reports for one attempt exactly once', async () => {
      const c = await register();
      const attemptId = randomUUID();
      const failed = {
        attemptId,
        state: 'update.install.failed',
        occurredAt: minutesAgo(10),
        appVersion: '1.0.0',
        releaseId: v2,
        errorCode: 'msi_1603',
      };
      const succeeded = {
        attemptId,
        state: 'update.install.succeeded',
        occurredAt: minutesAgo(5),
        appVersion: '2.0.0',
        releaseId: v2,
      };
      const before = await updates();
      await Promise.all([
        report(c, [succeeded]),
        report(c, [failed]),
        report(c, [succeeded, failed]),
      ]);
      const after = await updates();
      expect(after.terminalAttempts - before.terminalAttempts).toBe(1);
      expect(after.failed - before.failed).toBe(1);
    });

    it('accepts only the strict built-in schema', async () => {
      const c = await register();
      const base = {
        attemptId: randomUUID(),
        state: 'update.download.started',
        occurredAt: minutesAgo(1),
        appVersion: '1.0.0',
      };
      for (const bad of [
        { ...base, state: 'app.opened' },
        { ...base, userId: 'someone' },
        { ...base, properties: { screen: 'home' } },
        { ...base, errorCode: 'Free text with spaces' },
      ]) {
        const response = await report(c, [bad]).expect(400);
        expect(response.body).toMatchObject({ code: 'validation_failed' });
      }
      await harness
        .as(c.credential)
        .post('/v1/client/update-attempts', { reports: [base], extra: 1 })
        .expect(400);
      await report(
        c,
        Array.from({ length: 51 }, () => base),
      ).expect(400);
      await report(c, []).expect(400);
    });

    it('rejects foreign or mismatched release and rollout ids and stale timestamps', async () => {
      const c = await register();
      const attemptId = randomUUID();
      const response = await report(c, [
        {
          attemptId,
          state: 'update.download.started',
          occurredAt: minutesAgo(1),
          appVersion: '1.0.0',
          releaseId: otherRelease,
        },
        {
          attemptId,
          state: 'update.download.started',
          occurredAt: minutesAgo(1),
          appVersion: '1.0.0',
          releaseId: v1,
          rolloutId: rollout2,
        },
        {
          attemptId,
          state: 'update.download.started',
          occurredAt: minutesAgo(1),
          appVersion: '1.0.0',
          rolloutId: randomUUID(),
        },
        {
          attemptId,
          state: 'update.download.started',
          occurredAt: iso(new Date(Date.now() - 40 * 24 * 3600 * 1000)),
          appVersion: '1.0.0',
        },
      ]).expect(200);
      expect(response.body).toEqual({
        accepted: 0,
        duplicates: 0,
        rejected: [
          { index: 0, code: 'unknown_release' },
          { index: 1, code: 'unknown_rollout' },
          { index: 2, code: 'unknown_rollout' },
          { index: 3, code: 'too_old' },
        ],
        reportingDisabled: false,
      });
    });

    it('clamps client timestamps from the future to the receive time', async () => {
      const c = await register();
      const attemptId = randomUUID();
      await report(c, [
        {
          attemptId,
          state: 'update.download.started',
          occurredAt: iso(new Date(Date.now() + 3600_000)),
          appVersion: '1.0.0',
        },
      ]).expect(200);
      const rows = (await harness.dataSource.query(
        `SELECT occurred_at, received_at FROM update_attempt_reports WHERE attempt_id = $1`,
        [attemptId],
      )) as { occurred_at: Date; received_at: Date }[];
      expect(rows[0]?.occurred_at.getTime()).toBe(rows[0]?.received_at.getTime());
    });

    it('rate limits report requests per installation', async () => {
      const c = await register();
      const base = {
        state: 'update.download.started',
        occurredAt: minutesAgo(1),
        appVersion: '1.0.0',
      };
      for (let i = 0; i < REPORT_LIMIT; i += 1) {
        await report(c, [{ ...base, attemptId: randomUUID() }]).expect(200);
      }
      const limited = await report(c, [{ ...base, attemptId: randomUUID() }]).expect(429);
      expect(limited.body).toMatchObject({ code: 'rate_limited' });
    });

    it('stores nothing while the application has update reporting turned off', async () => {
      const c = await register();
      await harness
        .as(owner)
        .patch(`/v1/applications/${appId}`, { updateReportingEnabled: false })
        .expect(200);
      const attemptId = randomUUID();
      const response = await report(c, lifecycle(attemptId)).expect(200);
      expect(response.body).toMatchObject({ accepted: 0, reportingDisabled: true });
      await harness
        .as(owner)
        .patch(`/v1/applications/${appId}`, { updateReportingEnabled: true })
        .expect(200);
      const rows = (await harness.dataSource.query(
        `SELECT count(*)::int AS n FROM update_attempt_reports WHERE attempt_id = $1`,
        [attemptId],
      )) as { n: number }[];
      expect(rows[0]?.n).toBe(0);
    });

    it('only accepts installation credentials', async () => {
      const body = {
        reports: [
          {
            attemptId: randomUUID(),
            state: 'update.download.started',
            occurredAt: minutesAgo(1),
            appVersion: '1.0.0',
          },
        ],
      };
      await request(harness.server).post('/v1/client/update-attempts').send(body).expect(401);
      await harness.as(owner).post('/v1/client/update-attempts', body).expect(403);
      await harness.as(ciKey).post('/v1/client/update-attempts', body).expect(403);
    });
  });

  describe('metrics', () => {
    it('reports update health with explicit denominators, pending and overdue attempts', async () => {
      const before = await updates(`?releaseId=${v2}`);
      const c = await register();
      for (let i = 0; i < 3; i += 1) {
        await report(c, lifecycle(randomUUID())).expect(200);
      }
      await report(c, lifecycle(randomUUID(), 'failed')).expect(200);
      const pendingId = randomUUID();
      await report(c, [
        {
          attemptId: pendingId,
          state: 'update.download.started',
          occurredAt: minutesAgo(60 * 30),
          appVersion: '1.0.0',
          releaseId: v2,
        },
      ]).expect(200);

      const after = await updates(`?releaseId=${v2}`);
      expect(after.window.days).toBe(7);
      expect(after.generatedAt).toBeDefined();
      expect(after.succeeded - before.succeeded).toBe(3);
      expect(after.failed - before.failed).toBe(1);
      expect(after.terminalAttempts).toBe(after.succeeded + after.failed);
      expect(after.successRateBps).toBe(
        Math.round((after.succeeded * 10000) / after.terminalAttempts),
      );
      expect(after.pendingAttempts - before.pendingAttempts).toBe(1);
      expect(after.overduePendingAttempts - before.overduePendingAttempts).toBe(1);
      expect(after.byRelease.find((row) => row.releaseId === v2)).toMatchObject({
        version: '2.0.0',
      });
      expect(
        after.topErrors.find((row) => row.errorCode === 'msi_1603')?.attempts,
      ).toBeGreaterThanOrEqual(1);

      const filtered = await updates(`?rolloutId=${rollout2}`);
      expect(filtered.filter.rolloutId).toBe(rollout2);
      const empty = await updates(`?releaseId=${v1}`);
      expect(empty).toMatchObject({
        terminalAttempts: 0,
        successRateBps: null,
        failureRateBps: null,
      });
    });

    it('computes adoption among installations active in the window', async () => {
      const metricsApp = await setUpApplication('metrics');
      const installs: Client[] = [];
      for (const version of ['1.0.0', '1.0.0', '1.0.0', '2.0.0']) {
        installs.push(await register(version, metricsApp.id));
      }
      const stale = await register('0.9.0', metricsApp.id);
      await harness.dataSource.query(
        `UPDATE installations SET last_seen_at = now() - interval '30 days' WHERE id = $1`,
        [stale.id],
      );

      const overview = (
        await harness
          .as(owner)
          .get(`/v1/applications/${metricsApp.id}/metrics/overview`)
          .expect(200)
      ).body as {
        activeInstallations: number;
        registeredInstallations: number;
        versions: { version: string; installations: number; shareBps: number }[];
        platforms: { platform: string; installations: number }[];
        channels: { slug: string; installations: number }[];
        window: { days: number };
      };
      expect(overview).toMatchObject({
        activeInstallations: 4,
        registeredInstallations: 5,
        window: { days: 7 },
      });
      expect(overview.versions).toEqual([
        { version: '1.0.0', installations: 3, shareBps: 7500 },
        { version: '2.0.0', installations: 1, shareBps: 2500 },
      ]);
      expect(overview.platforms).toEqual([
        { platform: 'windows', arch: 'x86_64', installations: 4 },
      ]);
      expect(overview.channels).toEqual([
        expect.objectContaining({ slug: 'stable', installations: 4 }),
      ]);

      const wide = (
        await harness
          .as(owner)
          .get(`/v1/applications/${metricsApp.id}/metrics/overview?windowDays=60`)
          .expect(200)
      ).body as { activeInstallations: number };
      expect(wide.activeInstallations).toBe(5);
      await harness
        .as(owner)
        .get(`/v1/applications/${metricsApp.id}/metrics/overview?windowDays=0`)
        .expect(400);
      await harness
        .as(owner)
        .get(`/v1/applications/${metricsApp.id}/metrics/overview?windowDays=91`)
        .expect(400);
    });

    it('scopes metrics to members with metrics.read', async () => {
      await harness.createUser('intruder@example.test');
      const intruder = await harness.login('intruder@example.test');
      for (const path of ['overview', 'updates']) {
        const response = await harness
          .as(intruder)
          .get(`/v1/applications/${appId}/metrics/${path}`)
          .expect(404);
        expect(response.body).toMatchObject({ code: 'not_found' });
        await harness.as(ciKey).get(`/v1/applications/${appId}/metrics/${path}`).expect(403);
      }
      for (const [email, role, status] of [
        ['viewer@example.test', 'viewer', 403],
        ['analyst@example.test', 'analyst', 200],
      ] as const) {
        await harness.createUser(email);
        await harness
          .as(owner)
          .post(`/v1/organizations/${orgId}/members`, { email, role })
          .expect(201);
        const session = await harness.login(email);
        await harness.as(session).get(`/v1/applications/${appId}/metrics/updates`).expect(status);
      }
    });
  });

  describe('bounded ingest under load', () => {
    it('ingests thousands of concurrent reports without double counting, and retries change nothing', async () => {
      const loadApp = await setUpApplication('load');
      const release = await publish('5.0.0', loadApp.id);
      const clients: Client[] = [];
      for (let i = 0; i < 20; i += 1) {
        clients.push(await register('4.0.0', loadApp.id));
      }
      const batches = clients.flatMap((c) =>
        Array.from({ length: 3 }, () => ({
          client: c,
          reports: Array.from({ length: 50 }, (_, n) => ({
            attemptId: randomUUID(),
            state: n % 5 === 0 ? 'update.install.failed' : 'update.install.succeeded',
            occurredAt: minutesAgo(5),
            appVersion: '4.0.0',
            releaseId: release,
            ...(n % 5 === 0 ? { errorCode: 'load_test' } : {}),
          })),
        })),
      );
      const started = Date.now();
      const responses = await Promise.all(batches.map((b) => report(b.client, b.reports)));
      const elapsed = Date.now() - started;
      expect(responses.every((r) => r.status === 200)).toBe(true);
      expect(responses.reduce((sum, r) => sum + (r.body as { accepted: number }).accepted, 0)).toBe(
        3000,
      );
      expect(elapsed).toBeLessThan(60_000);

      const metrics = async () =>
        (await harness.as(owner).get(`/v1/applications/${loadApp.id}/metrics/updates`).expect(200))
          .body as UpdateMetricsBody;
      const first = await metrics();
      expect(first).toMatchObject({
        terminalAttempts: 3000,
        succeeded: 2400,
        failed: 600,
        successRateBps: 8000,
      });

      const retries = await Promise.all(batches.map((b) => report(b.client, b.reports)));
      expect(
        retries.every(
          (r) => r.status === 200 && (r.body as { duplicates: number }).duplicates === 50,
        ),
      ).toBe(true);
      expect(await metrics()).toMatchObject({
        terminalAttempts: 3000,
        succeeded: 2400,
        failed: 600,
      });
    }, 180_000);
  });
});
