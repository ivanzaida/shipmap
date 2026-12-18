import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { BucketAlreadyOwnedByYou, CreateBucketCommand } from '@aws-sdk/client-s3';
import { runDueRollouts } from '@shipmap/database';
import { canonicalJson, cohortBucket, decodePublicKey, signingKeyId } from '@shipmap/domain';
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
const later = (seconds: number): Date => new Date(Date.now() + seconds * 1000);

interface RolloutBody {
  id: string;
  status: string;
  percentageBps: number;
  currentStage: number | null;
  stageEnteredAt: string | null;
  nextEvaluationAt: string | null;
  startsAt: string | null;
  lastDecision: string | null;
  policy: unknown;
}

const timePolicy = {
  stages: [
    { targetBps: 1000, minimumDurationSeconds: 60 },
    { targetBps: 5000, minimumDurationSeconds: 120 },
    { targetBps: 10000, minimumDurationSeconds: 0 },
  ],
};

describeIntegration('M6 automatic rollouts (HTTP + PostgreSQL + S3 + scheduler)', () => {
  let harness: Harness;
  let owner: Session;
  let orgId: string;
  let appId: string;
  let ciKey: string;
  let channelSeq = 0;
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const publicKeyB64 = publicKey.export({ format: 'jwk' }).x ?? '';
  const raw = decodePublicKey(publicKeyB64);
  if (!raw) {
    throw new Error('test key does not decode');
  }
  const keyId = signingKeyId(raw);
  let versionSeq = 0;

  const ci = () => harness.as(ciKey);

  async function publish(): Promise<{ id: string; version: string }> {
    versionSeq += 1;
    const version = `6.0.${versionSeq}`;
    const releaseId = (
      (await ci().post(`/v1/applications/${appId}/releases`, { version }).expect(201)).body as {
        id: string;
      }
    ).id;
    const bytes = Buffer.from(`installer ${version}`);
    const prepared = (
      await ci()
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
    await ci().post(`/v1/artifacts/${prepared.artifact.id}/finalize`).expect(202);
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
    await ci()
      .post(`/v1/releases/${releaseId}/publish`, {
        manifest: manifest.toString('base64url'),
        signature: sign(null, manifest, privateKey).toString('base64url'),
        keyId,
      })
      .expect(200);
    return { id: releaseId, version };
  }

  async function channel(
    visibility: 'public' | 'private' = 'public',
  ): Promise<{ id: string; slug: string }> {
    channelSeq += 1;
    const slug = `ch${channelSeq}`;
    const id = (
      (
        await harness
          .as(owner)
          .post(`/v1/applications/${appId}/channels`, { slug, name: slug, visibility })
          .expect(201)
      ).body as { id: string }
    ).id;
    return { id, slug };
  }

  async function register(
    slug: string,
    version = '1.0.0',
  ): Promise<{ id: string; credential: string }> {
    const response = await request(harness.server)
      .post('/v1/client/installations')
      .send({
        applicationId: appId,
        platform: 'windows',
        arch: 'x86_64',
        packageType: 'msi',
        currentVersion: version,
        channel: slug,
      })
      .expect(201);
    const body = response.body as { installationId: string; credential: string };
    return { id: body.installationId, credential: body.credential };
  }

  const rolloutOf = async (id: string): Promise<RolloutBody> =>
    (await ci().get(`/v1/rollouts/${id}`).expect(200)).body as RolloutBody;
  const decisionsOf = async (id: string): Promise<string[]> =>
    (
      (await ci().get(`/v1/rollouts/${id}/decisions`).expect(200)).body as {
        items: { decision: string; reason: string | null; actorType: string }[];
      }
    ).items
      .reverse()
      .map((d) => `${d.actorType}:${d.decision}${d.reason ? `:${d.reason}` : ''}`);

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
    harness = await startHarness();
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
    appId = (
      (
        await harness
          .as(owner)
          .post(`/v1/organizations/${orgId}/applications`, { slug: 'desk', name: 'Desk' })
          .expect(201)
      ).body as { id: string }
    ).id;
    await harness
      .as(owner)
      .post(`/v1/applications/${appId}/signing-keys`, { name: 'k', publicKey: publicKeyB64 })
      .expect(201);
    ciKey = (
      (
        await harness
          .as(owner)
          .post(`/v1/applications/${appId}/api-keys`, {
            name: 'ci',
            scopes: ['releases.read', 'releases.write', 'releases.publish'],
            expiresInDays: 1,
          })
          .expect(201)
      ).body as { secret: string }
    ).secret;
  }, 120_000);

  afterAll(async () => {
    await harness?.close();
  });

  it('validates policies strictly', async () => {
    const ch = await channel();
    const release = await publish();
    for (const policy of [
      { stages: [] },
      { stages: [{ targetBps: 500, minimumDurationSeconds: 0 }] },
      { stages: [{ targetBps: 10000, minimumDurationSeconds: 0 }], extra: true },
      {
        ...timePolicy,
        healthGates: {
          windowSeconds: 600,
          minimumCompletedAttempts: 0,
          maxFailureRateBps: 100,
          onInsufficientData: 'hold',
          onThresholdExceeded: 'pause',
        },
      },
      {
        ...timePolicy,
        healthGates: {
          windowSeconds: 600,
          minimumCompletedAttempts: 1,
          maxFailureRateBps: 100,
          onInsufficientData: 'advance',
          onThresholdExceeded: 'pause',
        },
      },
    ]) {
      const response = await ci()
        .post(`/v1/channels/${ch.id}/rollouts`, { releaseId: release.id, policy })
        .expect(400);
      expect(response.body).toMatchObject({ code: 'validation_failed' });
    }
    await ci()
      .post(`/v1/channels/${ch.id}/rollouts`, {
        releaseId: release.id,
        percentageBps: 100,
        policy: timePolicy,
      })
      .expect(400);
  });

  it('advances through stages only when the scheduler finds them due, as seen by clients', async () => {
    const ch = await channel();
    const release = await publish();
    const started = (
      await ci()
        .post(`/v1/channels/${ch.id}/rollouts`, { releaseId: release.id, policy: timePolicy })
        .expect(201)
    ).body as RolloutBody;
    expect(started).toMatchObject({
      status: 'running',
      percentageBps: 1000,
      currentStage: 0,
      lastDecision: 'started',
      policy: timePolicy,
    });
    const enteredAt = Date.parse(started.stageEnteredAt ?? '');
    expect(Date.parse(started.nextEvaluationAt ?? '') - enteredAt).toBe(60_000);

    const fleet: { id: string; credential: string }[] = [];
    for (let i = 0; i < 12; i += 1) {
      fleet.push(await register(ch.slug));
    }
    const salt =
      (
        (await harness.dataSource.query(`SELECT cohort_salt FROM rollouts WHERE id = $1`, [
          started.id,
        ])) as { cohort_salt: string }[]
      )[0]?.cohort_salt ?? '';
    const offered = async () => {
      const ids: string[] = [];
      for (const c of fleet) {
        const body = (
          await harness
            .as(c.credential)
            .post('/v1/client/updates/check', { currentVersion: '1.0.0' })
            .expect(200)
        ).body as { status: string };
        if (body.status === 'update_available') ids.push(c.id);
      }
      return ids.sort();
    };
    const expected = (bps: number) =>
      fleet
        .filter((c) => cohortBucket(started.id, salt, c.id) < bps)
        .map((c) => c.id)
        .sort();
    expect(await offered()).toEqual(expected(1000));

    expect((await runDueRollouts(harness.dataSource, new Date(enteredAt + 59_000))).advanced).toBe(
      0,
    );
    expect(await runDueRollouts(harness.dataSource, new Date(enteredAt + 60_000))).toMatchObject({
      advanced: 1,
    });
    expect(await rolloutOf(started.id)).toMatchObject({
      status: 'running',
      percentageBps: 5000,
      currentStage: 1,
    });
    expect(await offered()).toEqual(expected(5000));

    expect(
      await runDueRollouts(harness.dataSource, new Date(enteredAt + 60_000 + 120_000)),
    ).toMatchObject({ completed: 1 });
    expect(await rolloutOf(started.id)).toMatchObject({
      status: 'completed',
      percentageBps: 10000,
    });
    expect(await offered()).toEqual(fleet.map((c) => c.id).sort());
    expect(await decisionsOf(started.id)).toEqual([
      'api_key:started',
      'scheduler:stage_advanced',
      'scheduler:completed',
    ]);
    const distribution = (await ci().get(`/v1/channels/${ch.id}/distribution`).expect(200))
      .body as { baseline: { version: string } };
    expect(distribution.baseline.version).toBe(release.version);
  });

  it('pauses on real failure reports and restarts the dwell on resume', async () => {
    const ch = await channel();
    const release = await publish();
    const policy = {
      stages: [
        { targetBps: 10000 - 1, minimumDurationSeconds: 60 },
        { targetBps: 10000, minimumDurationSeconds: 0 },
      ],
      healthGates: {
        windowSeconds: 600,
        minimumCompletedAttempts: 3,
        maxFailureRateBps: 2000,
        onInsufficientData: 'hold',
        onThresholdExceeded: 'pause',
      },
    };
    const rollout = (
      await ci()
        .post(`/v1/channels/${ch.id}/rollouts`, { releaseId: release.id, policy })
        .expect(201)
    ).body as RolloutBody;
    const enteredAt = Date.parse(rollout.stageEnteredAt ?? '');
    // Too little data: hold.
    expect(await runDueRollouts(harness.dataSource, new Date(enteredAt + 61_000))).toMatchObject({
      held: 1,
    });

    for (let i = 0; i < 4; i += 1) {
      const c = await register(ch.slug);
      // Gates count only installations the server offered the release.
      const offer = (
        await harness
          .as(c.credential)
          .post('/v1/client/updates/check', { currentVersion: '1.0.0' })
          .expect(200)
      ).body as { status: string };
      expect(offer.status).toBe('update_available');
      const attemptId = randomUUID();
      await harness
        .as(c.credential)
        .post('/v1/client/update-attempts', {
          reports: [
            {
              attemptId,
              state: i < 2 ? 'update.install.failed' : 'update.install.succeeded',
              occurredAt: new Date().toISOString(),
              appVersion: '1.0.0',
              releaseId: release.id,
              rolloutId: rollout.id,
              ...(i < 2 ? { errorCode: 'msi_1603' } : {}),
            },
          ],
        })
        .expect(200);
    }
    expect(await runDueRollouts(harness.dataSource, later(400))).toMatchObject({ paused: 1 });
    const paused = await rolloutOf(rollout.id);
    expect(paused).toMatchObject({ status: 'paused', percentageBps: 9999, nextEvaluationAt: null });
    expect(await decisionsOf(rollout.id)).toEqual([
      'api_key:started',
      'scheduler:held:insufficient_data',
      'scheduler:paused:failure_threshold_exceeded',
    ]);
    expect((await runDueRollouts(harness.dataSource, later(4000))).paused).toBe(0);

    const before = Date.now();
    const resumed = (await ci().post(`/v1/rollouts/${rollout.id}/resume`).expect(200))
      .body as RolloutBody;
    const resumedAt = Date.parse(resumed.stageEnteredAt ?? '');
    expect(resumedAt).toBeGreaterThanOrEqual(before - 5);
    expect(Date.parse(resumed.nextEvaluationAt ?? '') - resumedAt).toBe(60_000);
  });

  it('requires a reason to bypass the gates and records it', async () => {
    const ch = await channel();
    const release = await publish();
    const rollout = (
      await ci()
        .post(`/v1/channels/${ch.id}/rollouts`, { releaseId: release.id, policy: timePolicy })
        .expect(201)
    ).body as RolloutBody;
    const missing = await ci()
      .post(`/v1/rollouts/${rollout.id}/advance`, { percentageBps: 5000 })
      .expect(400);
    expect(missing.body).toMatchObject({ code: 'validation_failed' });
    await ci()
      .post(`/v1/rollouts/${rollout.id}/advance`, { percentageBps: 3000, reason: 'hotfix' })
      .expect(400);
    const advanced = (
      await ci()
        .post(`/v1/rollouts/${rollout.id}/advance`, {
          percentageBps: 5000,
          reason: 'Security fix, skip soak',
        })
        .expect(200)
    ).body as RolloutBody;
    expect(advanced).toMatchObject({
      percentageBps: 5000,
      currentStage: 1,
      lastDecision: 'manual_advance',
    });
    const decisions = (await ci().get(`/v1/rollouts/${rollout.id}/decisions`).expect(200)).body as {
      items: { decision: string; reason: string; details: Record<string, unknown> }[];
    };
    expect(decisions.items[0]).toMatchObject({
      decision: 'manual_advance',
      reason: 'Security fix, skip soak',
      details: { gatesBypassed: true },
    });
    const lower = await ci()
      .post(`/v1/rollouts/${rollout.id}/advance`, { percentageBps: 1000, reason: 'x' })
      .expect(409);
    expect(lower.body).toMatchObject({ code: 'percentage_not_increasing' });
  });

  it('holds the channel slot for a scheduled rollout without offering it, and revocation stops it', async () => {
    const ch = await channel();
    const release = await publish();
    const startsAt = later(3600).toISOString();
    const scheduled = (
      await ci()
        .post(`/v1/channels/${ch.id}/rollouts`, {
          releaseId: release.id,
          policy: timePolicy,
          startsAt,
        })
        .expect(201)
    ).body as RolloutBody;
    expect(scheduled).toMatchObject({ status: 'scheduled', percentageBps: 0, startsAt });
    const c = await register(ch.slug);
    expect(
      (
        (
          await harness
            .as(c.credential)
            .post('/v1/client/updates/check', { currentVersion: '1.0.0' })
            .expect(200)
        ).body as { status: string }
      ).status,
    ).toBe('up_to_date');
    const other = await publish();
    const busy = await ci()
      .post(`/v1/channels/${ch.id}/rollouts`, { releaseId: other.id, percentageBps: 100 })
      .expect(409);
    expect(busy.body).toMatchObject({ code: 'rollout_active' });
    await ci().post(`/v1/rollouts/${scheduled.id}/pause`).expect(409);
    expect((await ci().get(`/v1/channels/${ch.id}/distribution`).expect(200)).body).toMatchObject({
      activeRollout: { id: scheduled.id, status: 'scheduled' },
    });

    await ci().post(`/v1/releases/${release.id}/revoke`, { reason: 'bad build' }).expect(200);
    expect(await rolloutOf(scheduled.id)).toMatchObject({
      status: 'revoked',
      nextEvaluationAt: null,
    });
    expect(await decisionsOf(scheduled.id)).toEqual(['api_key:revoked:bad build']);
    expect((await runDueRollouts(harness.dataSource, later(7200))).started).toBe(0);
  });

  it('hides rollout decisions from other tenants', async () => {
    const ch = await channel();
    const release = await publish();
    const rollout = (
      await ci()
        .post(`/v1/channels/${ch.id}/rollouts`, { releaseId: release.id, policy: timePolicy })
        .expect(201)
    ).body as RolloutBody;
    await harness.createUser('intruder@example.test');
    const intruder = await harness.login('intruder@example.test');
    for (const path of [`/v1/rollouts/${rollout.id}/decisions`, `/v1/rollouts/${rollout.id}`]) {
      const response = await harness.as(intruder).get(path).expect(404);
      expect(response.body).toMatchObject({ code: 'not_found' });
    }
    await harness
      .as(intruder)
      .post(`/v1/rollouts/${rollout.id}/advance`, { percentageBps: 5000, reason: 'x' })
      .expect(404);
    await harness.as(intruder).post(`/v1/rollouts/${rollout.id}/pause`).expect(404);
  });
});
