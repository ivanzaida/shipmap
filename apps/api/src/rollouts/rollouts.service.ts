import { randomBytes } from 'node:crypto';
import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import type {
  AdvanceRolloutRequest,
  ChannelDistribution,
  EditRolloutPolicyRequest,
  EndRolloutRequest,
  Page,
  PageQuery,
  Rollout,
  RolloutDecision,
  StartRolloutRequest,
} from '@shipmap/contracts';
import {
  ChannelEntity,
  ChannelReleaseEntity,
  ReleaseEntity,
  RolloutDecisionEntity,
  RolloutEntity,
  recordHeadRefreshNeeded,
  recordReleaseEvent,
  recordRolloutEvent,
  type RolloutDecisionKind,
} from '@shipmap/database';
import {
  MAX_BPS,
  checkAdvance,
  checkCancel,
  checkPause,
  checkPolicyEdit,
  checkResume,
  checkStartPercentage,
  compareVersions,
  completesRollout,
  parsePolicy,
  stageEvaluationAt,
  validatePolicy,
  type PolicyEditDenial,
  type PolicyEditProblemCode,
  type RolloutDenial,
  type RolloutPolicy,
  WITHDRAWN_REASON,
} from '@shipmap/domain';
import type { DataSource, EntityManager } from 'typeorm';
import { AccessService } from '../access/access.service';
import { auditActor } from '../audit/actor';
import { AuditService } from '../audit/audit.service';
import type { Caller } from '../auth/current.decorator';
import { ApiError } from '../common/api-error';
import { uniqueViolation } from '../common/db-errors';
import { toRollout, toRolloutDecision } from '../common/mappers';
import { decodeCursor, toPage } from '../common/pagination';
import { DistributionService } from '../distribution/distribution.service';
import { CLOCK, DATA_SOURCE, type Clock } from '../providers';

const DENIAL_MESSAGES: Record<RolloutDenial, string> = {
  rollout_not_running: 'The rollout is not running',
  rollout_not_paused: 'The rollout is not paused',
  rollout_not_active: 'The rollout has already ended',
  percentage_out_of_range: 'percentageBps must be an integer from 0 to 10000',
  percentage_not_increasing: 'Rollout percentages can only increase',
};

function denial(code: RolloutDenial): ApiError {
  return code === 'percentage_out_of_range'
    ? ApiError.validation([{ path: 'percentageBps', message: DENIAL_MESSAGES[code] }])
    : new ApiError(HttpStatus.CONFLICT, code, DENIAL_MESSAGES[code]);
}

const POLICY_EDIT_MESSAGES: Record<PolicyEditDenial, string> = {
  rollout_not_active: 'The rollout has already ended',
  rollout_not_automatic: 'Only staged rollouts have a plan to edit; use advance instead',
  rollout_changed: 'The rollout changed since it was loaded; reload it and try again',
  policy_unchanged: 'The plan is the same as the current one',
};

const POLICY_PROBLEM_MESSAGES: Record<PolicyEditProblemCode, string> = {
  too_many_stages: 'a rollout has at most 20 stages, counting the ones already passed',
  invalid_share: 'must be a whole number from 0 to 10000 basis points',
  invalid_duration: 'must be a whole number of seconds from 0 to 90 days',
  current_share_fixed: 'the current stage is live; its share cannot change',
  below_current_share: 'must be above the current share',
  not_rising: 'must be above the previous stage',
  last_not_full: 'the last stage must reach 10000 (100%)',
  invalid_gate: 'is outside the allowed range',
};

function policyEditDenial(code: PolicyEditDenial, rollout: RolloutEntity): ApiError {
  const details =
    code === 'rollout_changed'
      ? {
          status: rollout.status,
          policyVersion: rollout.policyVersion,
          currentStage: rollout.currentStage,
        }
      : undefined;
  return new ApiError(HttpStatus.CONFLICT, code, POLICY_EDIT_MESSAGES[code], details);
}

type RolloutAction = 'pause' | 'resume' | 'cancel' | 'advance';

interface DecisionChange {
  fromStage: number | null;
  fromBps: number;
  reason?: string | null;
  details?: Record<string, unknown>;
}

/**
 * Manual and automatic rollouts (M3, M6). One rollout per channel occupies the
 * active slot (scheduled, running or paused), enforced by locking the channel
 * row and by a partial unique index. Every path locks the channel before the
 * rollout, like the scheduler, so they serialize instead of deadlocking.
 * Reaching 100% completes the rollout and approves the release as baseline.
 * Automatic stages are advanced by the worker (`runDueRollouts`); a manual
 * advance of an automatic rollout bypasses its health gates and therefore
 * requires a recorded reason.
 */
@Injectable()
export class RolloutsService {
  constructor(
    @Inject(DATA_SOURCE) private readonly dataSource: DataSource,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly distribution: DistributionService,
  ) {}

  async start(caller: Caller, channelId: string, input: StartRolloutRequest): Promise<Rollout> {
    const now = this.clock.now();
    let policy: RolloutPolicy | null = null;
    let startsAt: Date | null = null;
    if ('policy' in input) {
      const problem = validatePolicy(input.policy);
      policy = parsePolicy(input.policy);
      if (problem || !policy) {
        throw ApiError.validation([{ path: 'policy', message: problem ?? 'invalid policy' }]);
      }
      if (input.startsAt) {
        startsAt = new Date(input.startsAt);
        if (startsAt.getTime() <= now.getTime()) {
          startsAt = null;
        }
      }
    } else {
      const startDenial = checkStartPercentage(input.percentageBps);
      if (startDenial) {
        throw denial(startDenial);
      }
    }

    try {
      return await this.dataSource.transaction(async (manager) => {
        const { channel, application } = await this.access.requireChannel(
          caller.principal,
          channelId,
          'releases.publish',
          manager,
        );
        await this.lockChannel(manager, channel.id);
        if (await this.distribution.slotHolder(manager, channel.id)) {
          throw ApiError.conflict('rollout_active', 'The channel already has an active rollout');
        }

        const release = await manager.findOneBy(ReleaseEntity, {
          id: input.releaseId,
          applicationId: application.id,
        });
        if (!release) {
          throw ApiError.notFound('Release');
        }
        if (release.status !== 'published') {
          throw ApiError.conflict('release_not_published', 'Only published releases can roll out');
        }
        const entry = await manager.findOneBy(ChannelReleaseEntity, {
          channelId: channel.id,
          releaseId: release.id,
        });
        if (entry?.withdrawnAt) {
          throw ApiError.conflict(
            'release_withdrawn',
            'The release was withdrawn from this channel',
          );
        }
        if (entry?.approvedAt) {
          throw ApiError.conflict(
            'already_baseline',
            'The release is already approved in this channel',
          );
        }
        const baseline = await this.distribution.baseline(manager, channel.id);
        if (baseline && compareVersions(release.version, baseline.version) <= 0) {
          throw ApiError.conflict(
            'not_newer_than_baseline',
            `The release must be newer than the channel baseline ${baseline.version}`,
          );
        }

        const creator = this.creator(caller);
        if (!entry) {
          // Starting a rollout promotes the release; a signed head must list
          // it before enforcing clients accept it (ADR 0021).
          await recordHeadRefreshNeeded(manager, channel, 'promoted', release, now, creator);
          await manager.save(
            manager.create(ChannelReleaseEntity, {
              channelId: channel.id,
              releaseId: release.id,
              applicationId: application.id,
              promotedByType: creator.type,
              promotedById: creator.id,
              withdrawnAt: null,
              approvedAt: null,
            }),
          );
        }

        const firstStage = policy?.stages[0];
        const enteredAt = startsAt ?? now;
        const percentageBps =
          'percentageBps' in input
            ? input.percentageBps
            : startsAt
              ? 0
              : (firstStage?.targetBps ?? 0);
        let rollout = await manager.save(
          manager.create(RolloutEntity, {
            applicationId: application.id,
            channelId: channel.id,
            releaseId: release.id,
            baselineReleaseId: baseline?.id ?? null,
            status: startsAt ? 'scheduled' : 'running',
            percentageBps,
            cohortSalt: randomBytes(16).toString('base64url'),
            createdByType: creator.type,
            createdById: creator.id,
            pausedAt: null,
            completedAt: null,
            endedAt: null,
            endReason: null,
            policy,
            policyVersion: 1,
            currentStage: policy ? 0 : null,
            stageEnteredAt: policy ? enteredAt : null,
            nextEvaluationAt: policy ? (startsAt ?? stageEvaluationAt(policy, 0, now)) : null,
            startsAt,
            lastDecision: startsAt ? null : 'started',
            lastDecisionAt: startsAt ? null : now,
          }),
        );
        if (!startsAt) {
          await this.recordDecision(manager, rollout, caller, 'started', now, {
            fromStage: null,
            fromBps: 0,
          });
        }
        await this.audit.record(manager, {
          organizationId: application.organizationId,
          applicationId: application.id,
          actor: auditActor(caller.principal),
          action: startsAt ? 'rollout.scheduled' : 'rollout.started',
          resourceType: 'rollout',
          resourceId: rollout.id,
          requestId: caller.requestId,
          details: {
            channelId: channel.id,
            releaseId: release.id,
            version: release.version,
            baselineReleaseId: baseline?.id ?? null,
            percentageBps,
            automatic: policy !== null,
            startsAt: startsAt?.toISOString() ?? null,
          },
        });
        if (!startsAt && completesRollout(percentageBps)) {
          rollout = await this.complete(manager, rollout, caller, application.organizationId, now);
        }
        return toRollout(rollout, release.version);
      });
    } catch (error) {
      if (uniqueViolation(error) === 'UQ_rollouts_active_channel') {
        throw ApiError.conflict('rollout_active', 'The channel already has an active rollout');
      }
      throw error;
    }
  }

  async list(caller: Caller, channelId: string, query: PageQuery): Promise<Page<Rollout>> {
    await this.access.requireChannel(caller.principal, channelId, 'releases.read');
    const cursor = decodeCursor(query.cursor);
    const builder = this.dataSource
      .getRepository(RolloutEntity)
      .createQueryBuilder('ro')
      .where('ro.channel_id = :channelId', { channelId })
      .orderBy('ro.created_at', 'DESC')
      .addOrderBy('ro.id', 'DESC')
      .limit(query.limit + 1);
    if (cursor) {
      builder.andWhere('(ro.created_at, ro.id) < (:t, :i)', { t: cursor.createdAt, i: cursor.id });
    }
    const rollouts = await builder.getMany();
    const versions = await this.versions(this.dataSource.manager, rollouts);
    return toPage(rollouts, query.limit, (rollout) =>
      toRollout(rollout, versions.get(rollout.releaseId) ?? ''),
    );
  }

  async get(caller: Caller, rolloutId: string): Promise<Rollout> {
    const { rollout } = await this.requireRollout(caller, rolloutId, 'releases.read');
    const versions = await this.versions(this.dataSource.manager, [rollout]);
    return toRollout(rollout, versions.get(rollout.releaseId) ?? '');
  }

  /** Decision history, newest first. */
  async decisions(
    caller: Caller,
    rolloutId: string,
    query: PageQuery,
  ): Promise<Page<RolloutDecision>> {
    const { rollout } = await this.requireRollout(caller, rolloutId, 'releases.read');
    const cursor = decodeCursor(query.cursor);
    const builder = this.dataSource
      .getRepository(RolloutDecisionEntity)
      .createQueryBuilder('d')
      .where('d.rollout_id = :rolloutId', { rolloutId: rollout.id })
      .orderBy('d.decided_at', 'DESC')
      .addOrderBy('d.id', 'DESC')
      .limit(query.limit + 1);
    if (cursor) {
      builder.andWhere('(d.decided_at, d.id) < (:t, :i)', { t: cursor.createdAt, i: cursor.id });
    }
    const rows = await builder.getMany();
    return toPage(
      rows.map((row) => Object.assign(row, { createdAt: row.decidedAt })),
      query.limit,
      toRolloutDecision,
    );
  }

  async distributionOf(caller: Caller, channelId: string): Promise<ChannelDistribution> {
    const { channel } = await this.access.requireChannel(
      caller.principal,
      channelId,
      'releases.read',
    );
    return this.dataSource.transaction('REPEATABLE READ', async (manager) => {
      const [snapshot, slot] = await Promise.all([
        this.distribution.snapshot(manager, channel.id),
        this.distribution.slotHolder(manager, channel.id),
      ]);
      const versions = await this.versions(manager, slot ? [slot] : []);
      return {
        channelId: channel.id,
        baseline: snapshot.baseline
          ? { releaseId: snapshot.baseline.id, version: snapshot.baseline.version }
          : null,
        activeRollout: slot ? toRollout(slot, versions.get(slot.releaseId) ?? '') : null,
      };
    });
  }

  pause(caller: Caller, rolloutId: string): Promise<Rollout> {
    return this.transition(caller, rolloutId, 'pause', {});
  }

  /**
   * Incoming webhook (ADR 0011): pauses the channel's running rollout. Only a
   * pause is possible; it is idempotent and never advances anything. Locks the
   * channel, then the rollout, like every other rollout change.
   */
  async pauseForIncomingWebhook(
    webhook: { id: string; channelId: string; organizationId: string },
    reason: string,
    requestId: string | null,
  ): Promise<'paused' | 'already_paused' | 'no_running_rollout'> {
    const now = this.clock.now();
    return this.dataSource.transaction(async (manager) => {
      await this.lockChannel(manager, webhook.channelId);
      const holder = await this.distribution.slotHolder(manager, webhook.channelId, true);
      if (!holder || holder.status === 'scheduled') {
        return 'no_running_rollout';
      }
      if (holder.status === 'paused') {
        return 'already_paused';
      }
      const fromStage = holder.currentStage;
      const fromBps = holder.percentageBps;
      holder.status = 'paused';
      holder.pausedAt = now;
      holder.nextEvaluationAt = null;
      holder.lastDecision = 'paused';
      holder.lastDecisionAt = now;
      const saved = await manager.save(holder);
      const entry = manager.create(RolloutDecisionEntity, {
        rolloutId: saved.id,
        applicationId: saved.applicationId,
        decidedAt: now,
        actorType: 'incoming_webhook',
        actorId: webhook.id,
        decision: 'paused',
        reason,
        fromStage,
        toStage: saved.currentStage,
        fromBps,
        toBps: saved.percentageBps,
        policyVersion: saved.policyVersion,
      });
      entry.details = {};
      await manager.save(entry);
      await recordRolloutEvent(manager, saved, entry);
      await this.audit.record(manager, {
        organizationId: webhook.organizationId,
        applicationId: saved.applicationId,
        actor: { type: 'incoming_webhook', id: webhook.id },
        action: 'rollout.paused',
        resourceType: 'rollout',
        resourceId: saved.id,
        requestId,
        details: {
          before: { status: 'running', percentageBps: fromBps },
          after: { status: 'paused', percentageBps: saved.percentageBps },
          reason,
        },
      });
      return 'paused';
    });
  }

  resume(caller: Caller, rolloutId: string): Promise<Rollout> {
    return this.transition(caller, rolloutId, 'resume', {});
  }

  cancel(caller: Caller, rolloutId: string, input: EndRolloutRequest): Promise<Rollout> {
    return this.transition(caller, rolloutId, 'cancel', { reason: input.reason });
  }

  advance(caller: Caller, rolloutId: string, input: AdvanceRolloutRequest): Promise<Rollout> {
    return this.transition(caller, rolloutId, 'advance', {
      percentageBps: input.percentageBps,
      reason: input.reason,
    });
  }

  /**
   * Changes the plan of a scheduled, running or paused staged rollout
   * (ADR 0020): the stages from the current one on and the health gates. The
   * same callers as start (`releases.publish`). Locks channel → release →
   * rollout like `runDueRollouts`, so an edit and a scheduler tick serialize:
   * the scheduler skips the locked channel and applies the new plan on its
   * next check, or the edit waits and is then judged against the stage the
   * tick left. `checkPolicyEdit` decides against the locked row; a stale
   * version or stage is 409 `rollout_changed`, never a silent overwrite. The
   * edit never moves the rollout (status, stage and share stay) and emits no
   * webhook or alert.
   */
  async editPolicy(
    caller: Caller,
    rolloutId: string,
    input: EditRolloutPolicyRequest,
  ): Promise<Rollout> {
    const now = this.clock.now();
    return this.dataSource.transaction(async (manager) => {
      const located = await manager.findOneBy(RolloutEntity, { id: rolloutId });
      if (!located) {
        throw ApiError.notFound('Rollout');
      }
      const { organization } = await this.access.requireApplication(
        caller.principal,
        located.applicationId,
        'releases.publish',
        manager,
        'Rollout',
      );
      await this.lockChannel(manager, located.channelId);
      await manager.query(`SELECT id FROM releases WHERE id = $1 FOR SHARE`, [located.releaseId]);
      const rollout = await manager
        .getRepository(RolloutEntity)
        .createQueryBuilder('ro')
        .setLock('pessimistic_write')
        .where('ro.id = :id', { id: rolloutId })
        .getOneOrFail();
      const stored = rollout.policy === null ? null : parsePolicy(rollout.policy);
      const result = checkPolicyEdit({
        status: rollout.status,
        policy: stored,
        policyVersion: rollout.policyVersion,
        currentStage: rollout.currentStage,
        stageEnteredAt: rollout.stageEnteredAt,
        proposal: {
          stages: input.stages,
          ...(input.healthGates ? { healthGates: input.healthGates } : {}),
          expectedPolicyVersion: input.expectedPolicyVersion,
          expectedStage: input.expectedStage,
        },
      });
      if (result.kind === 'denied') {
        throw policyEditDenial(result.denial, rollout);
      }
      if (result.kind === 'invalid') {
        throw ApiError.validation(
          result.problems.map((problem) => ({
            path: problem.path,
            code: problem.code,
            message: POLICY_PROBLEM_MESSAGES[problem.code],
          })),
        );
      }

      const before = { policyVersion: rollout.policyVersion, policy: stored };
      rollout.policy = result.policy;
      rollout.policyVersion = result.policyVersion;
      if (rollout.status === 'running') {
        rollout.nextEvaluationAt = result.nextEvaluationAt;
      }
      rollout.lastDecision = 'edited';
      rollout.lastDecisionAt = now;
      const saved = await manager.save(rollout);
      const after = { policyVersion: saved.policyVersion, policy: result.policy };
      await this.recordDecision(manager, saved, caller, 'edited', now, {
        fromStage: saved.currentStage,
        fromBps: saved.percentageBps,
        reason: input.reason ?? null,
        details: { before, after },
      });
      await this.audit.record(manager, {
        organizationId: organization.id,
        applicationId: saved.applicationId,
        actor: auditActor(caller.principal),
        action: 'rollout.policy_changed',
        resourceType: 'rollout',
        resourceId: saved.id,
        requestId: caller.requestId,
        details: {
          channelId: saved.channelId,
          releaseId: saved.releaseId,
          currentStage: saved.currentStage,
          before,
          after,
          ...(input.reason ? { reason: input.reason } : {}),
        },
      });
      const versions = await this.versions(manager, [saved]);
      return toRollout(saved, versions.get(saved.releaseId) ?? '');
    });
  }

  /**
   * Stop distribution in one channel without revoking the release globally.
   * Cancels the release's rollout there; the channel baseline falls back to
   * the previous approved release if this one was the baseline.
   */
  async withdraw(caller: Caller, channelId: string, releaseId: string): Promise<void> {
    const now = this.clock.now();
    await this.dataSource.transaction(async (manager) => {
      const { channel, application } = await this.access.requireChannel(
        caller.principal,
        channelId,
        'releases.publish',
        manager,
      );
      await this.lockChannel(manager, channel.id);
      const entry = await manager.findOneBy(ChannelReleaseEntity, {
        channelId: channel.id,
        releaseId,
      });
      if (!entry) {
        throw ApiError.notFound('Channel release');
      }
      if (entry.withdrawnAt) {
        return;
      }
      await manager.update(ChannelReleaseEntity, { id: entry.id }, { withdrawnAt: now });
      const active = await this.distribution.slotHolder(manager, channel.id, true);
      const cancelled = active?.releaseId === releaseId ? active : null;
      if (cancelled) {
        const fromBps = cancelled.percentageBps;
        cancelled.status = 'cancelled';
        cancelled.pausedAt = null;
        cancelled.endedAt = now;
        cancelled.endReason = WITHDRAWN_REASON;
        cancelled.nextEvaluationAt = null;
        await manager.save(cancelled);
        await this.recordDecision(manager, cancelled, caller, 'cancelled', now, {
          fromStage: cancelled.currentStage,
          fromBps,
          reason: WITHDRAWN_REASON,
        });
      }
      const withdrawn = await manager.findOneByOrFail(ReleaseEntity, { id: releaseId });
      await recordReleaseEvent(manager, 'release.withdrawn', withdrawn, now, this.creator(caller), {
        channel,
      });
      await recordHeadRefreshNeeded(
        manager,
        channel,
        'withdrawn',
        withdrawn,
        now,
        this.creator(caller),
      );
      await this.audit.record(manager, {
        organizationId: application.organizationId,
        applicationId: application.id,
        actor: auditActor(caller.principal),
        action: 'release.withdrawn',
        resourceType: 'channel_release',
        resourceId: entry.id,
        requestId: caller.requestId,
        details: { channelId: channel.id, releaseId, cancelledRolloutId: cancelled?.id ?? null },
      });
    });
  }

  private async transition(
    caller: Caller,
    rolloutId: string,
    action: RolloutAction,
    options: { reason?: string; percentageBps?: number },
  ): Promise<Rollout> {
    const now = this.clock.now();
    return this.dataSource.transaction(async (manager) => {
      const located = await manager.findOneBy(RolloutEntity, { id: rolloutId });
      if (!located) {
        throw ApiError.notFound('Rollout');
      }
      // Authorize before taking any lock, then lock in the same order as
      // start, withdraw and the scheduler: channel first, then the rollout.
      await this.access.requireApplication(
        caller.principal,
        located.applicationId,
        'releases.publish',
        manager,
        'Rollout',
      );
      await this.lockChannel(manager, located.channelId);
      const { rollout, organizationId } = await this.requireRollout(
        caller,
        rolloutId,
        'releases.publish',
        manager,
      );
      const policy = rollout.policy === null ? null : parsePolicy(rollout.policy);
      const before = { status: rollout.status, percentageBps: rollout.percentageBps };
      const fromStage = rollout.currentStage;
      let check: RolloutDenial | null;
      let decision: RolloutDecisionKind;
      let details: Record<string, unknown> = {};
      switch (action) {
        case 'pause':
          check = checkPause(rollout.status);
          rollout.status = 'paused';
          rollout.pausedAt = now;
          rollout.nextEvaluationAt = null;
          decision = 'paused';
          break;
        case 'resume':
          check = checkResume(rollout.status);
          rollout.status = 'running';
          rollout.pausedAt = null;
          if (policy && rollout.currentStage !== null) {
            // Resuming restarts the stage's dwell measurement (HANDOVER §8).
            rollout.stageEnteredAt = now;
            rollout.nextEvaluationAt = stageEvaluationAt(policy, rollout.currentStage, now);
          }
          decision = 'resumed';
          break;
        case 'cancel':
          check = checkCancel(rollout.status);
          rollout.status = 'cancelled';
          rollout.pausedAt = null;
          rollout.endedAt = now;
          rollout.endReason = options.reason ?? null;
          rollout.nextEvaluationAt = null;
          decision = 'cancelled';
          break;
        case 'advance': {
          const target = options.percentageBps ?? -1;
          check = checkAdvance(rollout.status, rollout.percentageBps, target);
          decision = 'manual_advance';
          if (!check && policy && rollout.currentStage !== null) {
            if (!options.reason) {
              throw ApiError.validation([
                {
                  path: 'reason',
                  message:
                    'a reason is required to bypass the health gates of an automatic rollout',
                },
              ]);
            }
            const stage = policy.stages.findIndex((s) => s.targetBps === target);
            if (stage <= rollout.currentStage) {
              throw ApiError.validation([
                { path: 'percentageBps', message: 'must equal the target of a later policy stage' },
              ]);
            }
            rollout.currentStage = stage;
            rollout.stageEnteredAt = now;
            rollout.nextEvaluationAt = stageEvaluationAt(policy, stage, now);
            details = { gatesBypassed: true };
          }
          rollout.percentageBps = target;
          break;
        }
      }
      if (check) {
        throw denial(check);
      }
      rollout.lastDecision = decision;
      rollout.lastDecisionAt = now;
      let saved = await manager.save(rollout);
      await this.recordDecision(manager, saved, caller, decision, now, {
        fromStage,
        fromBps: before.percentageBps,
        reason: options.reason ?? null,
        details,
      });
      await this.audit.record(manager, {
        organizationId,
        applicationId: rollout.applicationId,
        actor: auditActor(caller.principal),
        action: `rollout.${action === 'advance' ? 'advanced' : action === 'cancel' ? 'cancelled' : action === 'pause' ? 'paused' : 'resumed'}`,
        resourceType: 'rollout',
        resourceId: rollout.id,
        requestId: caller.requestId,
        details: {
          before,
          after: { status: saved.status, percentageBps: saved.percentageBps },
          ...(options.reason ? { reason: options.reason } : {}),
          ...details,
        },
      });
      if (action === 'advance' && completesRollout(saved.percentageBps)) {
        saved = await this.complete(manager, saved, caller, organizationId, now);
      }
      const versions = await this.versions(manager, [saved]);
      return toRollout(saved, versions.get(saved.releaseId) ?? '');
    });
  }

  /** 100% reached: the rollout completes and the release becomes approved. */
  private async complete(
    manager: EntityManager,
    rollout: RolloutEntity,
    caller: Caller,
    organizationId: string,
    now: Date,
  ): Promise<RolloutEntity> {
    const fromStage = rollout.currentStage;
    rollout.status = 'completed';
    rollout.percentageBps = MAX_BPS;
    rollout.completedAt = now;
    rollout.nextEvaluationAt = null;
    rollout.lastDecision = 'completed';
    rollout.lastDecisionAt = now;
    if (rollout.policy !== null) {
      const policy = parsePolicy(rollout.policy);
      rollout.currentStage = policy ? policy.stages.length - 1 : rollout.currentStage;
    }
    const saved = await manager.save(rollout);
    await manager.update(
      ChannelReleaseEntity,
      { channelId: rollout.channelId, releaseId: rollout.releaseId },
      { approvedAt: now },
    );
    await this.recordDecision(manager, saved, caller, 'completed', now, {
      fromStage,
      fromBps: MAX_BPS,
    });
    await this.audit.record(manager, {
      organizationId,
      applicationId: rollout.applicationId,
      actor: auditActor(caller.principal),
      action: 'rollout.completed',
      resourceType: 'rollout',
      resourceId: rollout.id,
      requestId: caller.requestId,
      details: { channelId: rollout.channelId, releaseId: rollout.releaseId },
    });
    return saved;
  }

  private async recordDecision(
    manager: EntityManager,
    rollout: RolloutEntity,
    caller: Caller,
    decision: RolloutDecisionKind,
    now: Date,
    change: DecisionChange,
  ): Promise<void> {
    const actor = this.creator(caller);
    const entry = manager.create(RolloutDecisionEntity, {
      rolloutId: rollout.id,
      applicationId: rollout.applicationId,
      decidedAt: now,
      actorType: actor.type,
      actorId: actor.id,
      decision,
      reason: change.reason ?? null,
      fromStage: change.fromStage,
      toStage: rollout.currentStage,
      fromBps: change.fromBps,
      toBps: rollout.percentageBps,
      policyVersion: rollout.policyVersion,
    });
    entry.details = change.details ?? {};
    await manager.save(entry);
    await recordRolloutEvent(manager, rollout, entry);
  }

  private creator(caller: Caller): { type: 'user' | 'api_key'; id: string } {
    return caller.principal.kind === 'user'
      ? { type: 'user', id: caller.principal.userId }
      : { type: 'api_key', id: caller.principal.apiKeyId };
  }

  private async lockChannel(manager: EntityManager, channelId: string): Promise<void> {
    await manager
      .getRepository(ChannelEntity)
      .createQueryBuilder('c')
      .setLock('pessimistic_write')
      .where('c.id = :id', { id: channelId })
      .getOne();
  }

  private async requireRollout(
    caller: Caller,
    rolloutId: string,
    permission: 'releases.read' | 'releases.publish',
    manager: EntityManager = this.dataSource.manager,
  ): Promise<{ rollout: RolloutEntity; organizationId: string }> {
    const query = manager
      .getRepository(RolloutEntity)
      .createQueryBuilder('ro')
      .where('ro.id = :rolloutId', { rolloutId });
    if (permission === 'releases.publish') {
      query.setLock('pessimistic_write');
    }
    const rollout = await query.getOne();
    if (!rollout) {
      throw ApiError.notFound('Rollout');
    }
    const { organization } = await this.access.requireApplication(
      caller.principal,
      rollout.applicationId,
      permission,
      manager,
      'Rollout',
    );
    return { rollout, organizationId: organization.id };
  }

  private async versions(
    manager: EntityManager,
    rollouts: RolloutEntity[],
  ): Promise<Map<string, string>> {
    const ids = [...new Set(rollouts.map((rollout) => rollout.releaseId))];
    if (ids.length === 0) {
      return new Map();
    }
    const releases = await manager
      .getRepository(ReleaseEntity)
      .createQueryBuilder('r')
      .where('r.id IN (:...ids)', { ids })
      .getMany();
    return new Map(releases.map((release) => [release.id, release.version]));
  }
}
