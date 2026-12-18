import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DataSource } from 'typeorm';
import { createAppDataSource } from './data-source';
import { runDueRollouts } from './rollout-scheduler';

const databaseUrl = process.env.TEST_DATABASE_URL ?? '';
const describeIntegration = databaseUrl ? describe : describe.skip;

const HOUR = 3600;
const T0 = new Date(Math.floor(Date.now() / 1000) * 1000);
const at = (seconds: number): Date => new Date(T0.getTime() + seconds * 1000);

const timeOnly = {
  stages: [
    { targetBps: 500, minimumDurationSeconds: HOUR },
    { targetBps: 2000, minimumDurationSeconds: 2 * HOUR },
    { targetBps: 10000, minimumDurationSeconds: 0 },
  ],
};
const gated = {
  ...timeOnly,
  healthGates: {
    windowSeconds: HOUR,
    minimumCompletedAttempts: 10,
    maxFailureRateBps: 1000,
    onInsufficientData: 'hold',
    onThresholdExceeded: 'pause',
  },
};

async function one(dataSource: DataSource, sql: string, parameters: unknown[]): Promise<string> {
  const rows: unknown = await dataSource.query(sql, parameters);
  const row: unknown = Array.isArray(rows) ? rows[0] : undefined;
  if (typeof row !== 'object' || row === null || !('id' in row) || typeof row.id !== 'string') {
    throw new Error('Expected one row with an id');
  }
  return row.id;
}

interface RolloutRow {
  status: string;
  percentage_bps: number;
  current_stage: number;
  stage_entered_at: Date;
  next_evaluation_at: Date | null;
}

describeIntegration('automatic rollout scheduler (PostgreSQL, test clock)', () => {
  let dataSource: DataSource;
  let userId: string;
  let orgId: string;
  let appId: string;
  let keyId: string;
  let installationId: string;
  let homeChannelId: string;
  let version = 0;

  async function publishedRelease(): Promise<string> {
    version += 1;
    const id = await one(
      dataSource,
      `INSERT INTO releases (application_id, version, version_precedence, created_by_type, created_by_id)
       VALUES ($1, $2, $2, 'user', $3) RETURNING id`,
      [appId, `30.0.${version}`, userId],
    );
    await dataSource.query(
      `UPDATE releases SET status = 'published', manifest = $2, manifest_digest = $3, signature = $4,
         signing_key_id = $5, published_at = now() WHERE id = $1`,
      [id, Buffer.from('{}'), 'd'.repeat(64), 's'.repeat(86), keyId],
    );
    return id;
  }

  /** A channel with a policy rollout entered at `enteredAt`, due after stage 0's dwell. */
  async function rollout(
    policy: object,
    options: {
      stage?: number;
      bps?: number;
      enteredAt?: Date;
      status?: string;
      startsAt?: Date;
    } = {},
  ): Promise<{ rolloutId: string; releaseId: string; channelId: string }> {
    const channelId = await one(
      dataSource,
      `INSERT INTO channels (application_id, slug, name) VALUES ($1, $2, 'c') RETURNING id`,
      [appId, `c-${randomBytes(4).toString('hex')}`],
    );
    const releaseId = await publishedRelease();
    await dataSource.query(
      `INSERT INTO channel_releases (channel_id, release_id, application_id, promoted_by_type, promoted_by_id)
       VALUES ($1, $2, $3, 'user', $4)`,
      [channelId, releaseId, appId, userId],
    );
    const stage = options.stage ?? 0;
    const enteredAt = options.enteredAt ?? T0;
    const stages = (policy as typeof timeOnly).stages;
    const dwell = stages[stage]?.minimumDurationSeconds ?? 0;
    const status = options.status ?? 'running';
    const rolloutId = await one(
      dataSource,
      `INSERT INTO rollouts (application_id, channel_id, release_id, status, percentage_bps, cohort_salt,
         created_by_type, created_by_id, policy, current_stage, stage_entered_at, next_evaluation_at, starts_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'user', $7, $8, $9, $10, $11, $12) RETURNING id`,
      [
        appId,
        channelId,
        releaseId,
        status,
        status === 'scheduled' ? 0 : (options.bps ?? stages[stage]?.targetBps ?? 0),
        'A'.repeat(22),
        userId,
        JSON.stringify(policy),
        stage,
        enteredAt,
        status === 'scheduled' ? options.startsAt : new Date(enteredAt.getTime() + dwell * 1000),
        options.startsAt ?? null,
      ],
    );
    return { rolloutId, releaseId, channelId };
  }

  async function state(rolloutId: string): Promise<RolloutRow> {
    const rows = (await dataSource.query(
      `SELECT status, percentage_bps, current_stage, stage_entered_at, next_evaluation_at FROM rollouts WHERE id = $1`,
      [rolloutId],
    )) as RolloutRow[];
    const row = rows[0];
    if (!row) {
      throw new Error('rollout missing');
    }
    return row;
  }

  async function decisions(rolloutId: string): Promise<string[]> {
    const rows = (await dataSource.query(
      `SELECT decision, reason FROM rollout_decisions WHERE rollout_id = $1 ORDER BY decided_at, id`,
      [rolloutId],
    )) as { decision: string; reason: string | null }[];
    return rows.map((row) => (row.reason ? `${row.decision}:${row.reason}` : row.decision));
  }

  /** A fresh installation, optionally offered `releaseId` as the server records it. */
  async function installation(offered: { releaseId: string; rolloutId: string } | null) {
    const id = randomUUID();
    await dataSource.query(
      `INSERT INTO installations (id, application_id, organization_id, channel_id, credential_hash, platform, arch,
         package_type, current_version) VALUES ($1, $2, $3, $4, $5, 'windows', 'x86_64', 'msi', '1.0.0')`,
      [id, appId, orgId, homeChannelId, randomBytes(32).toString('hex')],
    );
    if (offered) {
      await dataSource.query(
        `INSERT INTO update_offers (installation_id, release_id, application_id, organization_id, rollout_id,
           first_offered_at, last_offered_at) VALUES ($1, $2, $3, $4, $5, now(), now())`,
        [id, offered.releaseId, appId, orgId, offered.rolloutId],
      );
    }
    return id;
  }

  /**
   * Terminal attempts for a rollout, each from its own installation that was
   * offered the release, with reports received at `receivedAt`. `from` puts
   * them all on one given installation instead.
   */
  async function attempts(
    rolloutId: string,
    releaseId: string,
    succeeded: number,
    failed: number,
    outcomeAt: Date,
    receivedAt = outcomeAt,
    from?: string,
  ) {
    for (let i = 0; i < succeeded + failed; i += 1) {
      const attemptId = randomUUID();
      const outcome = i < failed ? 'failed' : 'succeeded';
      const installationId = from ?? (await installation({ releaseId, rolloutId }));
      await dataSource.query(
        `INSERT INTO update_attempts (installation_id, attempt_id, application_id, organization_id, release_id,
           rollout_id, last_state, outcome, outcome_at, source_version, first_occurred_at, last_occurred_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, '1.0.0', $9, $9)`,
        [
          installationId,
          attemptId,
          appId,
          orgId,
          releaseId,
          rolloutId,
          outcome === 'failed' ? 'update.install.failed' : 'update.install.succeeded',
          outcome,
          outcomeAt,
        ],
      );
      await dataSource.query(
        `INSERT INTO update_attempt_reports (application_id, organization_id, installation_id, attempt_id, state,
           occurred_at, received_at, app_version, release_id, rollout_id)
         VALUES ($1, $2, $3, $4, 'update.install.started', $5, $6, '1.0.0', $7, $8)`,
        [appId, orgId, installationId, attemptId, outcomeAt, receivedAt, releaseId, rolloutId],
      );
    }
  }

  /** Global revocation exactly as the API performs it. */
  async function revoke(releaseId: string): Promise<void> {
    await dataSource.transaction(async (manager) => {
      await manager.query(`SELECT id FROM releases WHERE id = $1 FOR UPDATE`, [releaseId]);
      await manager.query(
        `UPDATE releases SET status = 'revoked', revoked_at = now(), revoke_reason = 'race' WHERE id = $1`,
        [releaseId],
      );
      await manager.query(
        `UPDATE rollouts SET status = 'revoked', paused_at = NULL, ended_at = now(), end_reason = 'release revoked'
          WHERE release_id = $1 AND status IN ('scheduled', 'running', 'paused')`,
        [releaseId],
      );
    });
  }

  beforeAll(async () => {
    dataSource = createAppDataSource(databaseUrl);
    await dataSource.initialize();
    await dataSource.runMigrations();
    // Only this suite's rollouts may be due; earlier suites may have left others.
    await dataSource.query(
      `UPDATE rollouts SET next_evaluation_at = NULL
        WHERE policy IS NOT NULL AND status IN ('scheduled', 'running')`,
    );
    userId = await one(
      dataSource,
      `INSERT INTO users (email_normalized, display_name, password_hash, status)
       VALUES ($1, 'Scheduler', 'hash', 'active') RETURNING id`,
      [`sched-${randomBytes(4).toString('hex')}@example.test`],
    );
    orgId = await one(
      dataSource,
      `INSERT INTO organizations (slug, name) VALUES ($1, 'S') RETURNING id`,
      [`sched-${randomBytes(4).toString('hex')}`],
    );
    appId = await one(
      dataSource,
      `INSERT INTO applications (organization_id, slug, name) VALUES ($1, 'app', 'App') RETURNING id`,
      [orgId],
    );
    keyId = await one(
      dataSource,
      `INSERT INTO signing_keys (application_id, key_id, name, public_key, created_by_user_id)
       VALUES ($1, $2, 'k', $3, $4) RETURNING id`,
      [appId, 'a'.repeat(32), 'A'.repeat(43), userId],
    );
    const channel = await one(
      dataSource,
      `INSERT INTO channels (application_id, slug, name) VALUES ($1, 'install-home', 'h') RETURNING id`,
      [appId],
    );
    homeChannelId = channel;
    installationId = randomUUID();
    await dataSource.query(
      `INSERT INTO installations (id, application_id, organization_id, channel_id, credential_hash, platform, arch,
         package_type, current_version) VALUES ($1, $2, $3, $4, $5, 'windows', 'x86_64', 'msi', '1.0.0')`,
      [installationId, appId, orgId, channel, randomBytes(32).toString('hex')],
    );
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await dataSource.destroy();
    }
  });

  it('respects the minimum dwell time to the second and never advances twice', async () => {
    const { rolloutId } = await rollout(timeOnly);
    expect((await runDueRollouts(dataSource, at(HOUR - 1))).evaluated).toBe(0);
    expect(await state(rolloutId)).toMatchObject({ current_stage: 0, percentage_bps: 500 });

    const first = await runDueRollouts(dataSource, at(HOUR));
    expect(first).toMatchObject({ evaluated: 1, advanced: 1 });
    const advanced = await state(rolloutId);
    expect(advanced).toMatchObject({ status: 'running', current_stage: 1, percentage_bps: 2000 });
    expect(advanced.stage_entered_at.getTime()).toBe(at(HOUR).getTime());
    expect(advanced.next_evaluation_at?.getTime()).toBe(at(3 * HOUR).getTime());

    expect((await runDueRollouts(dataSource, at(HOUR))).evaluated).toBe(0);
    expect((await runDueRollouts(dataSource, at(3 * HOUR - 1))).evaluated).toBe(0);
    expect(await runDueRollouts(dataSource, at(3 * HOUR))).toMatchObject({ completed: 1 });
    expect(await state(rolloutId)).toMatchObject({ status: 'completed', percentage_bps: 10000 });
    expect(await decisions(rolloutId)).toEqual(['stage_advanced', 'completed']);
    const approved = (await dataSource.query(
      `SELECT approved_at FROM channel_releases cr JOIN rollouts r ON r.release_id = cr.release_id AND r.channel_id = cr.channel_id WHERE r.id = $1`,
      [rolloutId],
    )) as { approved_at: Date | null }[];
    expect(approved[0]?.approved_at).not.toBeNull();
  });

  it('advances only one stage after long downtime; the next stage dwells from when it starts', async () => {
    const { rolloutId } = await rollout(timeOnly);
    const muchLater = at(500 * HOUR);
    expect(await runDueRollouts(dataSource, muchLater)).toMatchObject({ advanced: 1 });
    expect(await state(rolloutId)).toMatchObject({ current_stage: 1 });
    expect((await runDueRollouts(dataSource, muchLater)).evaluated).toBe(0);
    expect((await state(rolloutId)).next_evaluation_at?.getTime()).toBe(
      muchLater.getTime() + 2 * HOUR * 1000,
    );
  });

  it('holds on insufficient data and records the hold once', async () => {
    const { rolloutId, releaseId } = await rollout(gated);
    await attempts(rolloutId, releaseId, 9, 0, at(HOUR - 60));
    expect(await runDueRollouts(dataSource, at(HOUR))).toMatchObject({ held: 1 });
    expect(await runDueRollouts(dataSource, at(HOUR + 300))).toMatchObject({ held: 1 });
    expect(await state(rolloutId)).toMatchObject({ status: 'running', current_stage: 0 });
    expect(await decisions(rolloutId)).toEqual(['held:insufficient_data']);

    // Enough fresh, healthy data arrives: the gate passes.
    await attempts(rolloutId, releaseId, 1, 0, at(HOUR + 400));
    expect(await runDueRollouts(dataSource, at(HOUR + 600))).toMatchObject({ advanced: 1 });
    expect(await decisions(rolloutId)).toEqual(['held:insufficient_data', 'stage_advanced']);
  });

  it('holds on stale data', async () => {
    const { rolloutId, releaseId } = await rollout(gated);
    // Outcomes inside the window, but the last report was received before it.
    await attempts(rolloutId, releaseId, 20, 0, at(HOUR + 2 * HOUR - 10), at(HOUR - 10));
    expect(await runDueRollouts(dataSource, at(3 * HOUR))).toMatchObject({ held: 1 });
    expect(await decisions(rolloutId)).toEqual(['held:stale_data']);
  });

  it('only counts telemetry from the current stage', async () => {
    const { rolloutId, releaseId } = await rollout(gated, { enteredAt: at(0) });
    // Plenty of data, but all before the stage began.
    await attempts(rolloutId, releaseId, 50, 0, at(-60));
    expect(await runDueRollouts(dataSource, at(HOUR))).toMatchObject({ held: 1 });
  });

  it('counts one installation once, however many attempts it reports', async () => {
    const { rolloutId, releaseId } = await rollout(gated);
    // A single installation inventing 50 successes is one sample, not fifty.
    const lone = await installation({ releaseId, rolloutId });
    await attempts(rolloutId, releaseId, 50, 0, at(HOUR - 60), at(HOUR - 60), lone);
    expect(await runDueRollouts(dataSource, at(HOUR))).toMatchObject({ held: 1 });
    expect(await decisions(rolloutId)).toEqual(['held:insufficient_data']);
  });

  it('ignores installations the server never offered the release to', async () => {
    const { rolloutId, releaseId } = await rollout(gated);
    for (let i = 0; i < 20; i += 1) {
      await attempts(
        rolloutId,
        releaseId,
        1,
        0,
        at(HOUR - 60),
        at(HOUR - 60),
        await installation(null),
      );
    }
    expect(await runDueRollouts(dataSource, at(HOUR))).toMatchObject({ held: 1 });
  });

  it('pauses when the failure threshold is exceeded and then stays put', async () => {
    const { rolloutId, releaseId } = await rollout(gated);
    await attempts(rolloutId, releaseId, 15, 5, at(HOUR - 60));
    expect(await runDueRollouts(dataSource, at(HOUR))).toMatchObject({ paused: 1 });
    expect(await state(rolloutId)).toMatchObject({
      status: 'paused',
      current_stage: 0,
      percentage_bps: 500,
    });
    expect(await decisions(rolloutId)).toEqual(['paused:failure_threshold_exceeded']);
    // Later runs never touch a paused rollout.
    await runDueRollouts(dataSource, at(10 * HOUR));
    expect(await state(rolloutId)).toMatchObject({
      status: 'paused',
      current_stage: 0,
      percentage_bps: 500,
    });
    expect(await decisions(rolloutId)).toEqual(['paused:failure_threshold_exceeded']);
  });

  it('never double-advances under concurrent runs or after a restart', async () => {
    const { rolloutId } = await rollout(timeOnly);
    const results = await Promise.all(
      Array.from({ length: 5 }, () => runDueRollouts(dataSource, at(HOUR))),
    );
    expect(results.reduce((sum, run) => sum + run.advanced, 0)).toBe(1);
    expect(await state(rolloutId)).toMatchObject({ current_stage: 1, percentage_bps: 2000 });

    // A "restarted" worker with a fresh connection resumes from the database.
    const restarted = createAppDataSource(databaseUrl);
    await restarted.initialize();
    try {
      expect((await runDueRollouts(restarted, at(HOUR))).evaluated).toBe(0);
      expect(await runDueRollouts(restarted, at(3 * HOUR))).toMatchObject({ completed: 1 });
    } finally {
      await restarted.destroy();
    }
    expect(await decisions(rolloutId)).toEqual(['stage_advanced', 'completed']);
  });

  it('handles revocation racing a completing evaluation', async () => {
    for (let i = 0; i < 10; i += 1) {
      const { rolloutId, releaseId } = await rollout(timeOnly, { stage: 2 });
      await Promise.all([
        revoke(releaseId),
        runDueRollouts(dataSource, at(HOUR)),
        runDueRollouts(dataSource, at(HOUR)),
      ]);
      const rows = (await dataSource.query(
        `SELECT r.status, r.completed_at, rel.revoked_at FROM rollouts r JOIN releases rel ON rel.id = r.release_id
          WHERE r.id = $1`,
        [rolloutId],
      )) as { status: string; completed_at: Date | null; revoked_at: Date }[];
      const row = rows[0];
      expect(['revoked', 'completed']).toContain(row?.status);
      // Never completed after the release was revoked.
      if (row?.status === 'completed' && row.completed_at) {
        expect(row.completed_at.getTime()).toBeLessThanOrEqual(at(HOUR).getTime());
      }
      expect((await runDueRollouts(dataSource, at(2 * HOUR))).completed).toBe(0);
    }
  });

  it('starts a scheduled rollout at its start time', async () => {
    const { rolloutId } = await rollout(timeOnly, { status: 'scheduled', startsAt: at(60) });
    expect((await runDueRollouts(dataSource, at(59))).evaluated).toBe(0);
    expect(await runDueRollouts(dataSource, at(60))).toMatchObject({ started: 1 });
    const started = await state(rolloutId);
    expect(started).toMatchObject({ status: 'running', current_stage: 0, percentage_bps: 500 });
    expect(started.next_evaluation_at?.getTime()).toBe(at(60 + HOUR).getTime());
    expect(await decisions(rolloutId)).toEqual(['started']);
  });

  it('keeps stages monotonic and the policy unchanged without a version bump (ADR 0020)', async () => {
    const { rolloutId } = await rollout(timeOnly, { stage: 1 });
    await expect(
      dataSource.query(`UPDATE rollouts SET current_stage = 0 WHERE id = $1`, [rolloutId]),
    ).rejects.toThrow(/stage cannot go back/);
    await expect(
      dataSource.query(`UPDATE rollouts SET policy = '{"stages":[]}'::jsonb WHERE id = $1`, [
        rolloutId,
      ]),
    ).rejects.toThrow(/only the future/);
    await expect(
      dataSource.query(`UPDATE rollouts SET policy_version = policy_version + 1 WHERE id = $1`, [
        rolloutId,
      ]),
    ).rejects.toThrow(/only the future/);
    await expect(
      dataSource.query(
        `INSERT INTO rollouts (application_id, channel_id, release_id, status, percentage_bps, cohort_salt,
           created_by_type, created_by_id) SELECT application_id, channel_id, release_id, 'running', 0, cohort_salt,
           created_by_type, created_by_id FROM rollouts WHERE id = $1`,
        [rolloutId],
      ),
    ).rejects.toThrow(/UQ_rollouts_active_channel/);
  });
});
