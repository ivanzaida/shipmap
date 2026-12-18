import {
  evaluateRollout,
  healthWindowStart,
  parsePolicy,
  stageEvaluationAt,
  type Evaluation,
  type RolloutPolicy,
  type StageHealth,
} from '@shipmap/domain';
import type { DataSource, EntityManager } from 'typeorm';
import { ApplicationEntity } from './entities/application.entity';
import { AuditLogEntity } from './entities/audit-log.entity';
import { recordRolloutEvent } from './webhooks';
import { ChannelReleaseEntity } from './entities/channel-release.entity';
import {
  RolloutDecisionEntity,
  type RolloutDecisionKind,
} from './entities/rollout-decision.entity';
import { RolloutEntity } from './entities/rollout.entity';

const OVERDUE_MS = 24 * 60 * 60 * 1000;

export interface SchedulerRun {
  evaluated: number;
  started: number;
  advanced: number;
  completed: number;
  held: number;
  paused: number;
}

type Outcome = 'skipped' | 'waited' | 'started' | 'advanced' | 'completed' | 'held' | 'paused';

/**
 * Evaluates due automatic rollouts (HANDOVER §8 "Scheduler correctness").
 *
 * Each rollout is evaluated in its own transaction. Locks are taken in the
 * same order as every API path: channel (`SKIP LOCKED`, so concurrent workers
 * never block each other), then the release (`FOR SHARE`, serializing with
 * global revocation), then the rollout. State, stage and policy version are
 * re-read under those locks, so retried or concurrent runs and restarts are
 * idempotent and never advance twice. Each run advances a rollout by at most
 * one stage. Transitions, decision history and audit records commit
 * atomically; database triggers still enforce every rollout invariant.
 */
export async function runDueRollouts(
  dataSource: DataSource,
  now: Date,
  maxRollouts = 100,
): Promise<SchedulerRun> {
  const run: SchedulerRun = {
    evaluated: 0,
    started: 0,
    advanced: 0,
    completed: 0,
    held: 0,
    paused: 0,
  };
  const visited = new Set<string>();
  while (run.evaluated < maxRollouts) {
    const candidates = (await dataSource.query(
      `SELECT id FROM rollouts
        WHERE status IN ('scheduled', 'running') AND policy IS NOT NULL AND next_evaluation_at <= $1
        ORDER BY next_evaluation_at, id LIMIT $2`,
      [now, maxRollouts],
    )) as { id: string }[];
    const pending = candidates.filter((candidate) => !visited.has(candidate.id));
    if (pending.length === 0) {
      break;
    }
    for (const { id } of pending) {
      visited.add(id);
      const outcome = await dataSource.transaction((manager) => evaluateOne(manager, id, now));
      if (outcome === 'skipped') {
        continue;
      }
      run.evaluated += 1;
      if (outcome === 'started') run.started += 1;
      if (outcome === 'advanced') run.advanced += 1;
      if (outcome === 'completed') run.completed += 1;
      if (outcome === 'held') run.held += 1;
      if (outcome === 'paused') run.paused += 1;
      if (run.evaluated >= maxRollouts) {
        break;
      }
    }
  }
  return run;
}

async function evaluateOne(manager: EntityManager, rolloutId: string, now: Date): Promise<Outcome> {
  const located = (await manager.query(
    `SELECT channel_id, release_id FROM rollouts WHERE id = $1`,
    [rolloutId],
  )) as { channel_id: string; release_id: string }[];
  const target = located[0];
  if (!target) {
    return 'skipped';
  }
  const channel = (await manager.query(
    `SELECT id FROM channels WHERE id = $1 FOR UPDATE SKIP LOCKED`,
    [target.channel_id],
  )) as unknown[];
  if (channel.length === 0) {
    // Another worker or an API request holds this channel; retry next tick.
    return 'skipped';
  }
  const release = (await manager.query(`SELECT status FROM releases WHERE id = $1 FOR SHARE`, [
    target.release_id,
  ])) as { status: string }[];
  const rollout = await manager
    .getRepository(RolloutEntity)
    .createQueryBuilder('ro')
    .setLock('pessimistic_write')
    .where('ro.id = :id', { id: rolloutId })
    .getOne();

  // Re-check everything under the locks: another run may have handled it.
  if (
    !rollout ||
    !rollout.policy ||
    !rollout.nextEvaluationAt ||
    rollout.nextEvaluationAt.getTime() > now.getTime() ||
    (rollout.status !== 'scheduled' && rollout.status !== 'running') ||
    release[0]?.status !== 'published'
  ) {
    return 'skipped';
  }
  const policy = parsePolicy(rollout.policy);
  if (!policy || rollout.currentStage === null || rollout.stageEnteredAt === null) {
    // Stored policies were validated on start; refuse to act on anything else.
    await manager.update(RolloutEntity, { id: rollout.id }, { nextEvaluationAt: null });
    return 'skipped';
  }

  if (rollout.status === 'scheduled') {
    return start(manager, rollout, policy, now);
  }

  const health = policy.healthGates ? await stageHealth(manager, rollout, policy, now) : null;
  const evaluation = evaluateRollout({
    policy,
    stageIndex: rollout.currentStage,
    stageEnteredAt: rollout.stageEnteredAt,
    now,
    health,
  });
  return apply(manager, rollout, policy, evaluation, now);
}

async function start(
  manager: EntityManager,
  rollout: RolloutEntity,
  policy: RolloutPolicy,
  now: Date,
): Promise<Outcome> {
  const first = policy.stages[0];
  if (!first) {
    return 'skipped';
  }
  const from = rollout.percentageBps;
  rollout.status = 'running';
  rollout.percentageBps = first.targetBps;
  rollout.currentStage = 0;
  rollout.stageEnteredAt = now;
  rollout.nextEvaluationAt = stageEvaluationAt(policy, 0, now);
  rollout.lastDecision = 'started';
  rollout.lastDecisionAt = now;
  await manager.save(rollout);
  await record(manager, rollout, 'started', now, { fromStage: null, toStage: 0, fromBps: from });
  return 'started';
}

async function apply(
  manager: EntityManager,
  rollout: RolloutEntity,
  policy: RolloutPolicy,
  evaluation: Evaluation,
  now: Date,
): Promise<Outcome> {
  const fromStage = rollout.currentStage;
  const fromBps = rollout.percentageBps;
  switch (evaluation.kind) {
    case 'wait':
      await manager.update(
        RolloutEntity,
        { id: rollout.id },
        { nextEvaluationAt: evaluation.nextEvaluationAt },
      );
      return 'waited';
    case 'hold': {
      const label = `held:${evaluation.reason}`;
      const changed = rollout.lastDecision !== label;
      rollout.nextEvaluationAt = evaluation.nextEvaluationAt;
      if (changed) {
        rollout.lastDecision = label;
        rollout.lastDecisionAt = now;
      }
      await manager.save(rollout);
      if (changed) {
        // Record a hold once per stage and reason, not on every re-check.
        await record(manager, rollout, 'held', now, {
          fromStage,
          toStage: fromStage,
          fromBps,
          reason: evaluation.reason,
          details: evaluation.details,
        });
      }
      return 'held';
    }
    case 'pause':
      rollout.status = 'paused';
      rollout.pausedAt = now;
      rollout.nextEvaluationAt = null;
      rollout.lastDecision = 'paused';
      rollout.lastDecisionAt = now;
      await manager.save(rollout);
      await record(manager, rollout, 'paused', now, {
        fromStage,
        toStage: fromStage,
        fromBps,
        reason: evaluation.reason,
        details: evaluation.details,
      });
      return 'paused';
    case 'advance':
      if (evaluation.completes) {
        rollout.status = 'completed';
        rollout.percentageBps = 10000;
        rollout.currentStage = evaluation.toStage;
        rollout.completedAt = now;
        rollout.nextEvaluationAt = null;
        rollout.lastDecision = 'completed';
        rollout.lastDecisionAt = now;
        await manager.save(rollout);
        await manager
          .createQueryBuilder()
          .update(ChannelReleaseEntity)
          .set({ approvedAt: now })
          .where('channel_id = :channelId AND release_id = :releaseId', {
            channelId: rollout.channelId,
            releaseId: rollout.releaseId,
          })
          .andWhere('approved_at IS NULL AND withdrawn_at IS NULL')
          .execute();
        await record(manager, rollout, 'completed', now, {
          fromStage,
          toStage: evaluation.toStage,
          fromBps,
        });
        return 'completed';
      }
      rollout.percentageBps = evaluation.targetBps;
      rollout.currentStage = evaluation.toStage;
      rollout.stageEnteredAt = now;
      rollout.nextEvaluationAt = stageEvaluationAt(policy, evaluation.toStage, now);
      rollout.lastDecision = 'stage_advanced';
      rollout.lastDecisionAt = now;
      await manager.save(rollout);
      await record(manager, rollout, 'stage_advanced', now, {
        fromStage,
        toStage: evaluation.toStage,
        fromBps,
      });
      return 'advanced';
  }
}

/**
 * Health of the current stage, from the update-attempt projection only.
 *
 * Reports are untrusted input (ADR 0006), so a sample is one installation,
 * not one attempt: each installation counts once, by its latest outcome in
 * the window, and only if the server itself offered it this release
 * (`update_offers`, ADR 0016). One installation sending thousands of
 * invented attempts therefore weighs as much as any other.
 */
async function stageHealth(
  manager: EntityManager,
  rollout: RolloutEntity,
  policy: RolloutPolicy,
  now: Date,
): Promise<StageHealth> {
  const stageEnteredAt = rollout.stageEnteredAt ?? now;
  const windowStart = healthWindowStart({ policy, stageEnteredAt, now });
  const [counts, latest] = await Promise.all([
    manager.query(
      `WITH offered AS (
         SELECT a.* FROM update_attempts a
          WHERE a.rollout_id = $1
            AND EXISTS (SELECT 1 FROM update_offers o
                         WHERE o.installation_id = a.installation_id AND o.release_id = $6)
       ),
       latest AS (
         SELECT DISTINCT ON (installation_id) installation_id, outcome
           FROM offered
          WHERE outcome IS NOT NULL AND outcome_at >= $2 AND outcome_at <= $3
          ORDER BY installation_id, outcome_at DESC
       )
       SELECT
         (SELECT count(*) FROM latest) AS terminal,
         (SELECT count(*) FROM latest WHERE outcome = 'failed') AS failed,
         (SELECT count(DISTINCT installation_id) FROM offered
           WHERE outcome IS NULL AND first_occurred_at >= $4 AND last_occurred_at < $5) AS overdue`,
      [
        rollout.id,
        windowStart,
        now,
        stageEnteredAt,
        new Date(now.getTime() - OVERDUE_MS),
        rollout.releaseId,
      ],
    ) as Promise<{ terminal: string; failed: string; overdue: string }[]>,
    manager.query(
      `SELECT max(received_at) AS latest FROM update_attempt_reports
        WHERE rollout_id = $1 AND received_at <= $2`,
      [rollout.id, now],
    ) as Promise<{ latest: Date | null }[]>,
  ]);
  return {
    terminalAttempts: Number(counts[0]?.terminal ?? 0),
    failedAttempts: Number(counts[0]?.failed ?? 0),
    overduePendingAttempts: Number(counts[0]?.overdue ?? 0),
    latestReportAt: latest[0]?.latest ?? null,
  };
}

async function record(
  manager: EntityManager,
  rollout: RolloutEntity,
  decision: RolloutDecisionKind,
  now: Date,
  change: {
    fromStage: number | null;
    toStage: number | null;
    fromBps: number;
    reason?: string;
    details?: Record<string, unknown>;
  },
): Promise<void> {
  const entry = manager.create(RolloutDecisionEntity, {
    rolloutId: rollout.id,
    applicationId: rollout.applicationId,
    decidedAt: now,
    actorType: 'scheduler',
    actorId: null,
    decision,
    reason: change.reason ?? null,
    fromStage: change.fromStage,
    toStage: change.toStage,
    fromBps: change.fromBps,
    toBps: rollout.percentageBps,
    policyVersion: rollout.policyVersion,
  });
  entry.details = change.details ?? {};
  await manager.save(entry);
  await recordRolloutEvent(manager, rollout, entry);

  const application = await manager.findOneByOrFail(ApplicationEntity, {
    id: rollout.applicationId,
  });
  const audit = manager.create(AuditLogEntity, {
    organizationId: application.organizationId,
    applicationId: rollout.applicationId,
    actorType: 'system',
    actorId: null,
    action: `rollout.${decision}`,
    resourceType: 'rollout',
    resourceId: rollout.id,
    requestId: null,
  });
  audit.details = {
    channelId: rollout.channelId,
    releaseId: rollout.releaseId,
    fromStage: change.fromStage,
    toStage: change.toStage,
    fromBps: change.fromBps,
    toBps: rollout.percentageBps,
    ...(change.reason ? { reason: change.reason } : {}),
  };
  await manager.save(audit);
}
