import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { BucketAlreadyOwnedByYou, CreateBucketCommand } from '@aws-sdk/client-s3';
import { runDueRollouts } from '@shipmap/database';
import { canonicalJson, decodePublicKey, signingKeyId } from '@shipmap/domain';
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

interface Stage {
  targetBps: number;
  minimumDurationSeconds: number;
}
interface Policy {
  stages: Stage[];
  healthGates?: Record<string, unknown>;
}
interface RolloutBody {
  id: string;
  status: string;
  percentageBps: number;
  policy: Policy | null;
  policyVersion: number;
  currentStage: number | null;
  stageEnteredAt: string | null;
  nextEvaluationAt: string | null;
  lastDecision: string | null;
}
interface DecisionBody {
  decision: string;
  actorType: string;
  actorId: string | null;
  reason: string | null;
  fromStage: number | null;
  toStage: number | null;
  fromBps: number;
  toBps: number;
  policyVersion: number;
  details: Record<string, unknown>;
}
interface AuditBody {
  id: string;
  action: string;
  applicationId: string | null;
  resourceType: string;
  resourceId: string | null;
  actorId: string | null;
  details: Record<string, unknown>;
  createdAt: string;
}
interface PageBody<T> {
  items: T[];
  nextCursor: string | null;
}

const gates = {
  windowSeconds: 600,
  minimumCompletedAttempts: 5,
  maxFailureRateBps: 500,
  onInsufficientData: 'hold',
  onThresholdExceeded: 'pause',
};
const timePolicy: Policy = {
  stages: [
    { targetBps: 1000, minimumDurationSeconds: 60 },
    { targetBps: 5000, minimumDurationSeconds: 120 },
    { targetBps: 10000, minimumDurationSeconds: 0 },
  ],
};

/** ADR 0020: editing a started rollout's policy; audit log by application and time. */
describeIntegration('rollout policy edits and audit filters (HTTP + PostgreSQL + S3)', () => {
  let harness: Harness;
  let owner: Session;
  let ownerId: string;
  let admin: Session;
  let adminId: string;
  let publisher: Session;
  let viewer: Session;
  let orgId: string;
  let appId: string;
  let otherAppId: string;
  let ciKey: string;
  let bob: Session;
  let foreignOrgId: string;
  let foreignAppId: string;
  let channelSeq = 0;
  let versionSeq = 0;
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const publicKeyB64 = publicKey.export({ format: 'jwk' }).x ?? '';
  const raw = decodePublicKey(publicKeyB64);
  if (!raw) {
    throw new Error('test key does not decode');
  }
  const keyId = signingKeyId(raw);

  const ci = () => harness.as(ciKey);
  const id = (body: unknown): string => (body as { id: string }).id;

  async function publish(): Promise<string> {
    versionSeq += 1;
    const version = `20.0.${versionSeq}`;
    const releaseId = id(
      (await ci().post(`/v1/applications/${appId}/releases`, { version }).expect(201)).body,
    );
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
    await ci().post(`/v1/artifacts/${prepared.artifact.id}/finalize`).expect(200);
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
    return releaseId;
  }

  async function channel(): Promise<string> {
    channelSeq += 1;
    const slug = `ch${channelSeq}`;
    return id(
      (
        await harness
          .as(owner)
          .post(`/v1/applications/${appId}/channels`, { slug, name: slug })
          .expect(201)
      ).body,
    );
  }

  /** A new running rollout of a new release on a new channel. */
  async function startRollout(policy: Policy = timePolicy): Promise<RolloutBody> {
    const channelId = await channel();
    const releaseId = await publish();
    return (
      await ci().post(`/v1/channels/${channelId}/rollouts`, { releaseId, policy }).expect(201)
    ).body as RolloutBody;
  }

  const rolloutOf = async (rolloutId: string): Promise<RolloutBody> =>
    (await ci().get(`/v1/rollouts/${rolloutId}`).expect(200)).body as RolloutBody;
  const decisionsOf = async (rolloutId: string): Promise<DecisionBody[]> =>
    (
      (await ci().get(`/v1/rollouts/${rolloutId}/decisions?limit=100`).expect(200))
        .body as PageBody<DecisionBody>
    ).items.reverse();
  const edit = (
    session: Session | string,
    rolloutId: string,
    policy: Policy,
    expectedPolicyVersion: number,
    reason?: string,
  ) =>
    harness.as(session).put(`/v1/rollouts/${rolloutId}/policy`, {
      policy,
      expectedPolicyVersion,
      ...(reason ? { reason } : {}),
    });

  async function member(email: string, role: string): Promise<{ id: string; session: Session }> {
    const userId = await harness.createUser(email);
    await harness.as(owner).post(`/v1/organizations/${orgId}/members`, { email, role }).expect(201);
    return { id: userId, session: await harness.login(email) };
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
    harness = await startHarness();
    ownerId = await harness.createUser('owner@example.test');
    owner = await harness.login('owner@example.test');
    orgId = id(
      (
        await harness
          .as(owner)
          .post('/v1/organizations', { slug: 'acme', name: 'Acme' })
          .expect(201)
      ).body,
    );
    appId = id(
      (
        await harness
          .as(owner)
          .post(`/v1/organizations/${orgId}/applications`, { slug: 'desk', name: 'Desk' })
          .expect(201)
      ).body,
    );
    otherAppId = id(
      (
        await harness
          .as(owner)
          .post(`/v1/organizations/${orgId}/applications`, { slug: 'tool', name: 'Tool' })
          .expect(201)
      ).body,
    );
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
    const adminMember = await member('admin@example.test', 'admin');
    admin = adminMember.session;
    adminId = adminMember.id;
    publisher = (await member('publisher@example.test', 'publisher')).session;
    viewer = (await member('viewer@example.test', 'viewer')).session;

    await harness.createUser('bob@example.test');
    bob = await harness.login('bob@example.test');
    foreignOrgId = id(
      (
        await harness
          .as(bob)
          .post('/v1/organizations', { slug: 'globex', name: 'Globex' })
          .expect(201)
      ).body,
    );
    foreignAppId = id(
      (
        await harness
          .as(bob)
          .post(`/v1/organizations/${foreignOrgId}/applications`, { slug: 'gx', name: 'G' })
          .expect(201)
      ).body,
    );
  }, 120_000);

  afterAll(async () => {
    await harness?.close();
  });

  describe('editing a rollout policy', () => {
    it('extends and shortens the current stage and replaces later ones; the scheduler follows', async () => {
      const started = await startRollout();
      expect(started).toMatchObject({ status: 'running', currentStage: 0, policyVersion: 1 });
      const enteredAt = Date.parse(started.stageEnteredAt ?? '');

      const slower: Policy = {
        stages: [
          { targetBps: 1000, minimumDurationSeconds: 600 },
          { targetBps: 3000, minimumDurationSeconds: 60 },
          { targetBps: 10000, minimumDurationSeconds: 0 },
        ],
      };
      const edited = (await edit(owner, started.id, slower, 1, 'slow down').expect(200))
        .body as RolloutBody;
      expect(edited).toMatchObject({
        status: 'running',
        percentageBps: 1000,
        currentStage: 0,
        policyVersion: 2,
        policy: { stages: slower.stages },
        stageEnteredAt: started.stageEnteredAt,
        lastDecision: 'policy_edited',
      });
      expect(Date.parse(edited.nextEvaluationAt ?? '')).toBe(enteredAt + 600_000);

      // The old 60 s dwell no longer advances it; the new 600 s one does, to the new target.
      await runDueRollouts(harness.dataSource, later(61));
      expect(await rolloutOf(started.id)).toMatchObject({ currentStage: 0, percentageBps: 1000 });
      await runDueRollouts(harness.dataSource, later(601));
      const advanced = await rolloutOf(started.id);
      expect(advanced).toMatchObject({ currentStage: 1, percentageBps: 3000, policyVersion: 2 });
      // Keep the API's clock in step with the scheduler's.
      harness.clock.advance(601_000);

      // Shorten the (new) current stage to nothing: it is due at once and completes.
      const faster: Policy = {
        stages: [
          { targetBps: 1000, minimumDurationSeconds: 600 },
          { targetBps: 3000, minimumDurationSeconds: 0 },
          { targetBps: 10000, minimumDurationSeconds: 0 },
        ],
      };
      const shortened = (await edit(admin, started.id, faster, 2).expect(200)).body as RolloutBody;
      expect(shortened).toMatchObject({ policyVersion: 3, currentStage: 1 });
      expect(Date.parse(shortened.nextEvaluationAt ?? '')).toBe(
        Date.parse(advanced.stageEnteredAt ?? ''),
      );
      await runDueRollouts(harness.dataSource, later(602));
      harness.clock.reset();
      expect(await rolloutOf(started.id)).toMatchObject({
        status: 'completed',
        percentageBps: 10000,
        policyVersion: 3,
      });

      // History: each edit is a decision with its actor, versions and both policies.
      const decisions = await decisionsOf(started.id);
      expect(decisions.map((d) => `${d.actorType}:${d.decision}:v${d.policyVersion}`)).toEqual([
        'api_key:started:v1',
        'user:policy_edited:v2',
        'scheduler:stage_advanced:v2',
        'user:policy_edited:v3',
        'scheduler:completed:v3',
      ]);
      const firstEdit = decisions[1];
      expect(firstEdit).toMatchObject({
        actorId: ownerId,
        reason: 'slow down',
        fromStage: 0,
        toStage: 0,
        fromBps: 1000,
        toBps: 1000,
        details: {
          previousPolicyVersion: 1,
          previousPolicy: timePolicy,
          policy: { stages: slower.stages },
        },
      });
      expect(decisions[3]).toMatchObject({ actorId: adminId, reason: null });

      // Audit entries with the actor, before → after and the application.
      const audit = (
        await harness
          .as(owner)
          .get(
            `/v1/organizations/${orgId}/audit?action=rollout.policy_edited&resourceId=${started.id}`,
          )
          .expect(200)
      ).body as PageBody<AuditBody>;
      expect(audit.items).toHaveLength(2);
      expect(audit.items[1]).toMatchObject({
        actorId: ownerId,
        applicationId: appId,
        details: {
          reason: 'slow down',
          currentStage: 0,
          before: { policyVersion: 1, policy: timePolicy },
          after: { policyVersion: 2, policy: { stages: slower.stages } },
        },
      });

      // An outbox event for webhooks, carrying the actor for alerts.
      const events = (await harness.dataSource.query(
        `SELECT actor_type, actor_id, payload FROM outbox
          WHERE event_type = 'rollout.policy_edited' AND payload->'data'->'rollout'->>'id' = $1
          ORDER BY created_at`,
        [started.id],
      )) as { actor_type: string; actor_id: string; payload: { data: Record<string, unknown> } }[];
      expect(events.map((e) => [e.actor_type, e.actor_id])).toEqual([
        ['user', ownerId],
        ['user', adminId],
      ]);
      expect(events[0]?.payload.data).toMatchObject({
        decision: { kind: 'policy_edited', by: 'user', reason: 'slow down' },
      });
    });

    it('changes the health gates of a paused rollout and re-times it on resume', async () => {
      const started = await startRollout({ ...timePolicy, healthGates: gates });
      await harness.as(owner).post(`/v1/rollouts/${started.id}/pause`).expect(200);
      const edited = (
        await edit(owner, started.id, { stages: timePolicy.stages }, 1, 'gates too strict').expect(
          200,
        )
      ).body as RolloutBody;
      expect(edited).toMatchObject({
        status: 'paused',
        policyVersion: 2,
        nextEvaluationAt: null,
        policy: { stages: timePolicy.stages },
      });
      expect(edited.policy?.healthGates).toBeUndefined();
      const resumed = (
        await harness.as(owner).post(`/v1/rollouts/${started.id}/resume`).expect(200)
      ).body as RolloutBody;
      expect(Date.parse(resumed.nextEvaluationAt ?? '')).toBe(
        Date.parse(resumed.stageEnteredAt ?? '') + 60_000,
      );
      // Without gates, the dwell alone advances it.
      await runDueRollouts(harness.dataSource, later(61));
      expect(await rolloutOf(started.id)).toMatchObject({ currentStage: 1, percentageBps: 5000 });
    });

    it('refuses changes to passed stages or the live target, stale versions and invalid policies', async () => {
      const started = await startRollout();
      await runDueRollouts(harness.dataSource, later(61));
      // The editor saw stage 0 and version 1; the scheduler has since entered stage 1.
      expect(await rolloutOf(started.id)).toMatchObject({ currentStage: 1, policyVersion: 1 });
      const [s0, s1, s2] = timePolicy.stages as [Stage, Stage, Stage];

      const refusals: [Policy, number, number, string][] = [
        [
          { stages: [{ ...s0, minimumDurationSeconds: 30 }, s1, s2] },
          1,
          409,
          'passed_stage_changed',
        ],
        [{ stages: [s1, s2] }, 1, 409, 'passed_stage_changed'],
        [{ stages: [s0, { ...s1, targetBps: 4000 }, s2] }, 1, 409, 'current_stage_target_changed'],
        [timePolicy, 1, 409, 'policy_unchanged'],
        [
          { stages: [s0, s1, { ...s2, minimumDurationSeconds: 5 }] },
          2,
          409,
          'policy_version_conflict',
        ],
        [
          { stages: [s0, s1, { targetBps: 4000, minimumDurationSeconds: 0 }, s2] },
          1,
          400,
          'validation_failed',
        ],
        [{ stages: [s0, s1] }, 1, 400, 'validation_failed'],
        [
          { stages: [s0, s1, s2], healthGates: { ...gates, windowSeconds: 10 } },
          1,
          400,
          'validation_failed',
        ],
      ];
      for (const [policy, version, status, code] of refusals) {
        const response = await edit(owner, started.id, policy, version);
        expect({ status: response.status, code: (response.body as { code: string }).code }).toEqual(
          { status, code },
        );
      }
      const conflict = await edit(
        owner,
        started.id,
        { stages: [s0, s1, { ...s2, minimumDurationSeconds: 5 }] },
        2,
      );
      expect(conflict.body).toMatchObject({ details: { policyVersion: 1, currentStage: 1 } });
      // Malformed bodies are 400 before anything is read.
      for (const body of [
        { policy: timePolicy },
        { policy: timePolicy, expectedPolicyVersion: 0 },
        { policy: { ...timePolicy, extra: true }, expectedPolicyVersion: 1 },
        { policy: timePolicy, expectedPolicyVersion: 1, unknown: 1 },
      ]) {
        await harness.as(owner).put(`/v1/rollouts/${started.id}/policy`, body).expect(400);
      }
      expect(await rolloutOf(started.id)).toMatchObject({ policyVersion: 1, policy: timePolicy });
      expect((await decisionsOf(started.id)).map((d) => d.decision)).toEqual([
        'started',
        'stage_advanced',
      ]);

      // Only the future changes, even though the editor's view was a stage old.
      const later2 = { stages: [s0, s1, { ...s2, minimumDurationSeconds: 5 }] };
      await edit(owner, started.id, later2, 1).expect(200);
    });

    it('refuses completed, cancelled, revoked, scheduled and manual rollouts', async () => {
      const single: Policy = { stages: [{ targetBps: 10000, minimumDurationSeconds: 0 }] };
      const completed = await startRollout(single);
      expect(completed.status).toBe('completed');

      const cancelled = await startRollout();
      await harness.as(owner).post(`/v1/rollouts/${cancelled.id}/cancel`, {}).expect(200);

      const revokedChannel = await channel();
      const revokedRelease = await publish();
      const revoked = id(
        (
          await ci()
            .post(`/v1/channels/${revokedChannel}/rollouts`, {
              releaseId: revokedRelease,
              policy: timePolicy,
            })
            .expect(201)
        ).body,
      );
      await ci().post(`/v1/releases/${revokedRelease}/revoke`, { reason: 'bad' }).expect(200);

      const scheduled = id(
        (
          await ci()
            .post(`/v1/channels/${await channel()}/rollouts`, {
              releaseId: await publish(),
              policy: timePolicy,
              startsAt: later(3600).toISOString(),
            })
            .expect(201)
        ).body,
      );
      const manual = id(
        (
          await ci()
            .post(`/v1/channels/${await channel()}/rollouts`, {
              releaseId: await publish(),
              percentageBps: 500,
            })
            .expect(201)
        ).body,
      );

      const changed: Policy = {
        stages: [
          { targetBps: 1000, minimumDurationSeconds: 60 },
          { targetBps: 10000, minimumDurationSeconds: 0 },
        ],
      };
      for (const [rolloutId, code] of [
        [completed.id, 'rollout_not_active'],
        [cancelled.id, 'rollout_not_active'],
        [revoked, 'rollout_not_active'],
        [scheduled, 'rollout_not_started'],
        [manual, 'rollout_not_automatic'],
      ] as const) {
        const response = await edit(owner, rolloutId, changed, 1);
        expect({
          rolloutId,
          status: response.status,
          body: response.body as unknown,
        }).toMatchObject({ rolloutId, status: 409, body: { code } });
      }
      await edit(owner, randomUUID(), changed, 1).expect(404);
    });

    it('lets only owners and admins edit; API keys never', async () => {
      const started = await startRollout();
      const changed: Policy = {
        stages: [
          { targetBps: 1000, minimumDurationSeconds: 60 },
          { targetBps: 10000, minimumDurationSeconds: 0 },
        ],
      };
      for (const caller of [publisher, viewer]) {
        expect((await edit(caller, started.id, changed, 1).expect(403)).body).toMatchObject({
          code: 'forbidden',
        });
      }
      expect((await edit(ciKey, started.id, changed, 1).expect(403)).body).toMatchObject({
        code: 'insufficient_scope',
      });
      // Viewers still read the version they would need to edit.
      expect(
        (
          (await harness.as(viewer).get(`/v1/rollouts/${started.id}`).expect(200))
            .body as RolloutBody
        ).policyVersion,
      ).toBe(1);
      await edit(admin, started.id, changed, 1).expect(200);
    });

    it('hides other tenants’ rollouts behind 404', async () => {
      const started = await startRollout();
      const foreignKey = (
        (
          await harness
            .as(bob)
            .post(`/v1/applications/${foreignAppId}/api-keys`, {
              name: 'g',
              scopes: ['releases.read', 'releases.write', 'releases.publish'],
              expiresInDays: 1,
            })
            .expect(201)
        ).body as { secret: string }
      ).secret;
      for (const intruder of [bob, foreignKey]) {
        const response = await edit(
          intruder,
          started.id,
          { stages: timePolicy.stages.slice(1) },
          1,
        );
        expect(response.status).toBe(404);
        expect(response.body).toMatchObject({ code: 'not_found' });
      }
      expect(await rolloutOf(started.id)).toMatchObject({ policyVersion: 1 });
    });

    it('never lets two concurrent edits of the same version both win', async () => {
      const started = await startRollout();
      const a: Policy = {
        stages: [
          { targetBps: 1000, minimumDurationSeconds: 60 },
          { targetBps: 2000, minimumDurationSeconds: 60 },
          { targetBps: 10000, minimumDurationSeconds: 0 },
        ],
      };
      const b: Policy = {
        stages: [
          { targetBps: 1000, minimumDurationSeconds: 60 },
          { targetBps: 8000, minimumDurationSeconds: 60 },
          { targetBps: 10000, minimumDurationSeconds: 0 },
        ],
      };
      const [first, second] = await Promise.all([
        edit(owner, started.id, a, 1),
        edit(admin, started.id, b, 1),
      ]);
      expect([first.status, second.status].sort()).toEqual([200, 409]);
      const loser = first.status === 409 ? first : second;
      const winner = first.status === 200 ? a : b;
      expect(loser.body).toMatchObject({ code: 'policy_version_conflict' });
      expect(await rolloutOf(started.id)).toMatchObject({ policyVersion: 2, policy: winner });
      expect(
        (await decisionsOf(started.id)).filter((d) => d.decision === 'policy_edited'),
      ).toHaveLength(1);
    });

    it('serializes with a concurrent scheduler tick (lock order channel → release → rollout)', async () => {
      // The edit lowers stage 1 from 5000 to 4000 while the scheduler finds stage 0 due.
      // Either the edit commits first (the scheduler skipped the locked channel or waits
      // for nothing and enters 4000 under version 2), or the scheduler entered 5000 first
      // and the edit is refused because stage 1 is now live.
      const lowered: Policy = {
        stages: [
          { targetBps: 1000, minimumDurationSeconds: 60 },
          { targetBps: 4000, minimumDurationSeconds: 120 },
          { targetBps: 10000, minimumDurationSeconds: 0 },
        ],
      };
      for (let round = 0; round < 6; round += 1) {
        const started = await startRollout();
        const [, response] = await Promise.all([
          runDueRollouts(harness.dataSource, later(61)),
          edit(owner, started.id, lowered, 1),
        ]);
        // A tick that skipped the channel because the edit held it runs again.
        await runDueRollouts(harness.dataSource, later(61));
        const after = await rolloutOf(started.id);
        const decisions = await decisionsOf(started.id);
        if (response.status === 200) {
          expect(after).toMatchObject({ currentStage: 1, percentageBps: 4000, policyVersion: 2 });
          expect(decisions.map((d) => `${d.decision}:v${d.policyVersion}:${d.toBps}`)).toEqual([
            'started:v1:1000',
            'policy_edited:v2:1000',
            'stage_advanced:v2:4000',
          ]);
        } else {
          expect(response.status).toBe(409);
          expect(response.body).toMatchObject({ code: 'current_stage_target_changed' });
          expect(after).toMatchObject({ currentStage: 1, percentageBps: 5000, policyVersion: 1 });
          expect(decisions.map((d) => `${d.decision}:v${d.policyVersion}:${d.toBps}`)).toEqual([
            'started:v1:1000',
            'stage_advanced:v1:5000',
          ]);
        }
      }
    }, 60_000);

    it('is enforced by the database too', async () => {
      const started = await startRollout();
      await runDueRollouts(harness.dataSource, later(61));
      const update = (policy: Policy, versionStep = 1, where = `id = $2`) =>
        harness.dataSource.query(
          `UPDATE rollouts SET policy = $1::jsonb, policy_version = policy_version + ${versionStep} WHERE ${where}`,
          [JSON.stringify(policy), started.id],
        );
      const [s0, s1, s2] = timePolicy.stages as [Stage, Stage, Stage];
      const future = { stages: [s0, s1, { ...s2, minimumDurationSeconds: 9 }] };
      await expect(
        update({ stages: [{ ...s0, minimumDurationSeconds: 1 }, s1, s2] }),
      ).rejects.toThrow(/passed rollout stages cannot change/);
      await expect(update({ stages: [s0, { ...s1, targetBps: 4000 }, s2] })).rejects.toThrow(
        /keeps its target/,
      );
      await expect(update(future, 0)).rejects.toThrow(/only the future/);
      await expect(update(future, 2)).rejects.toThrow(/only the future/);
      await update(future);
      // A terminal rollout's policy never changes.
      await harness.as(owner).post(`/v1/rollouts/${started.id}/cancel`, {}).expect(200);
      await expect(
        update({ stages: [s0, s1, { ...s2, minimumDurationSeconds: 3 }] }),
      ).rejects.toThrow(/only the future/);
    });
  });

  describe('audit log filters', () => {
    const audit = (session: Session, query: string, limit = 100) =>
      harness.as(session).get(`/v1/organizations/${orgId}/audit?limit=${limit}${query}`);
    /** Every matching entry, following the cursor. */
    const items = async (query: string, limit = 100): Promise<AuditBody[]> => {
      const all: AuditBody[] = [];
      let cursor: string | null = null;
      do {
        const page = (
          await audit(
            owner,
            `${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
            limit,
          ).expect(200)
        ).body as PageBody<AuditBody>;
        all.push(...page.items);
        cursor = page.nextCursor;
      } while (cursor);
      return all;
    };

    it('filters by application within the organization only', async () => {
      await harness
        .as(owner)
        .post(`/v1/applications/${otherAppId}/channels`, { slug: 'only-tool', name: 'T' })
        .expect(201);
      const mine = await items(`&applicationId=${appId}`);
      expect(mine.length).toBeGreaterThan(10);
      expect(mine.every((entry) => entry.applicationId === appId)).toBe(true);
      const actions = new Set(mine.map((entry) => entry.action));
      for (const action of [
        'application.created',
        'signing_key.registered',
        'api_key.created',
        'channel.created',
        'release.published',
        'rollout.started',
        'rollout.policy_edited',
        'rollout.stage_advanced',
      ]) {
        expect(actions).toContain(action);
      }
      const tool = await items(`&applicationId=${otherAppId}`);
      expect(tool.map((entry) => entry.action).sort()).toEqual([
        'application.created',
        'channel.created',
      ]);
      // Organization-level entries belong to no application.
      const members = await items('&action=member.added');
      expect(members.length).toBe(3);
      expect(members.every((entry) => entry.applicationId === null)).toBe(true);
      // Combined with the other filters.
      expect(
        (await items(`&applicationId=${otherAppId}&action=channel.created`)).map((e) => e.action),
      ).toEqual(['channel.created']);

      // Another organization's application, or an unknown one, matches nothing.
      expect(await items(`&applicationId=${foreignAppId}`)).toEqual([]);
      expect(await items(`&applicationId=${randomUUID()}`)).toEqual([]);
      // ... and its owner cannot use the filter to read this organization.
      const probe = await audit(bob, `&applicationId=${foreignAppId}`);
      expect(probe.status).toBe(404);
      expect(probe.body).toMatchObject({ code: 'not_found' });
      // Its own log never shows this organization's entries.
      const foreign = (
        (
          await harness
            .as(bob)
            .get(`/v1/organizations/${foreignOrgId}/audit?limit=100&applicationId=${appId}`)
            .expect(200)
        ).body as PageBody<AuditBody>
      ).items;
      expect(foreign).toEqual([]);
      await audit(owner, '&applicationId=not-a-uuid').expect(400);
      // Members without audit.read are refused as before.
      await audit(publisher, `&applicationId=${appId}`).expect(403);
    });

    it('filters by time range: inclusive start, exclusive end, with stable pagination', async () => {
      // Entries at known times for an application with no other history.
      const appForTime = id(
        (
          await harness
            .as(owner)
            .post(`/v1/organizations/${orgId}/applications`, { slug: 'timed', name: 'Timed' })
            .expect(201)
        ).body,
      );
      const base = Date.parse('2026-06-01T12:00:00.000Z');
      const at = (minutes: number) => new Date(base + minutes * 60_000);
      for (const minutes of [0, 0, 10, 20, 30]) {
        await harness.dataSource.query(
          `INSERT INTO audit_logs (organization_id, application_id, actor_type, action, resource_type, resource_id, details, created_at)
           VALUES ($1, $2, 'system', 'test.timed', 'application', $2, '{}'::jsonb, $3)`,
          [orgId, appForTime, at(minutes)],
        );
      }
      const times = async (query: string) =>
        (await items(`&applicationId=${appForTime}&action=test.timed${query}`)).map(
          (entry) => (Date.parse(entry.createdAt) - base) / 60_000,
        );
      expect(await times('')).toEqual([30, 20, 10, 0, 0]);
      expect(await times(`&from=${at(10).toISOString()}`)).toEqual([30, 20, 10]);
      expect(await times(`&to=${at(20).toISOString()}`)).toEqual([10, 0, 0]);
      expect(await times(`&from=${at(0).toISOString()}&to=${at(30).toISOString()}`)).toEqual([
        20, 10, 0, 0,
      ]);
      // Offsets are accepted and mean the same instant.
      expect(
        await times(
          `&from=${encodeURIComponent('2026-06-01T14:10:00+02:00')}&to=${encodeURIComponent('2026-06-01T14:20:00.001+02:00')}`,
        ),
      ).toEqual([20, 10]);
      expect(await times(`&from=${at(31).toISOString()}`)).toEqual([]);

      // One entry per page: the cursor stays within the range and loses nothing.
      const paged = await items(
        `&applicationId=${appForTime}&action=test.timed&from=${at(0).toISOString()}&to=${at(30).toISOString()}`,
        1,
      );
      expect(paged.map((entry) => (Date.parse(entry.createdAt) - base) / 60_000)).toEqual([
        20, 10, 0, 0,
      ]);

      // Validation: real timestamps, start before end.
      for (const bad of [
        `&from=yesterday`,
        `&to=2026-06-01`,
        `&from=${at(10).toISOString()}&to=${at(10).toISOString()}`,
        `&from=${at(20).toISOString()}&to=${at(10).toISOString()}`,
      ]) {
        const response = await audit(owner, bad);
        expect({ bad, status: response.status }).toEqual({ bad, status: 400 });
      }
    });

    it('backfills the application of entries written before the column existed', async () => {
      const before = (await harness.dataSource.query(
        `SELECT id, application_id FROM audit_logs WHERE action <> 'test.timed' ORDER BY id`,
      )) as { id: string; application_id: string | null }[];
      const migration = harness.dataSource.migrations.find(
        (candidate) => candidate.name === 'EditableRolloutPolicyAndAuditApplication1798100000000',
      );
      if (!migration) {
        throw new Error('migration not loaded');
      }
      const runner = harness.dataSource.createQueryRunner();
      try {
        await migration.down(runner);
        await migration.up(runner);
      } finally {
        await runner.release();
      }
      const after = (await harness.dataSource.query(
        `SELECT id, application_id FROM audit_logs WHERE action <> 'test.timed' ORDER BY id`,
      )) as { id: string; application_id: string | null }[];
      // The backfill derives exactly what the API recorded at write time.
      expect(after).toEqual(before);
      expect(before.filter((row) => row.application_id === appId).length).toBeGreaterThan(10);
      expect(before.some((row) => row.application_id === null)).toBe(true);
    });
  });
});
