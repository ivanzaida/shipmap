import { randomBytes } from 'node:crypto';
import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import type {
  AdvanceRolloutRequest,
  ChannelDistribution,
  EndRolloutRequest,
  Page,
  PageQuery,
  Rollout,
  StartRolloutRequest,
} from '@shipmap/contracts';
import {
  ChannelEntity,
  ChannelReleaseEntity,
  ReleaseEntity,
  RolloutEntity,
} from '@shipmap/database';
import {
  checkAdvance,
  checkCancel,
  checkPause,
  checkResume,
  checkStartPercentage,
  compareVersions,
  completesRollout,
  type RolloutDenial,
} from '@shipmap/domain';
import type { DataSource, EntityManager } from 'typeorm';
import { AccessService } from '../access/access.service';
import { auditActor } from '../audit/actor';
import { AuditService } from '../audit/audit.service';
import type { Caller } from '../auth/current.decorator';
import { ApiError } from '../common/api-error';
import { uniqueViolation } from '../common/db-errors';
import { toRollout } from '../common/mappers';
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

type RolloutAction = 'pause' | 'resume' | 'cancel' | 'advance';

/**
 * Manual rollouts (M3). One active rollout per channel, enforced by locking
 * the channel row and by a partial unique index. Reaching 100% completes the
 * rollout and approves the release as a channel baseline.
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
    const startDenial = checkStartPercentage(input.percentageBps);
    if (startDenial) {
      throw denial(startDenial);
    }
    const now = this.clock.now();
    try {
      return await this.dataSource.transaction(async (manager) => {
        const { channel, application } = await this.access.requireChannel(
          caller.principal,
          channelId,
          'releases.publish',
          manager,
        );
        // Serialize rollout starts and promotions per channel.
        await manager
          .getRepository(ChannelEntity)
          .createQueryBuilder('c')
          .setLock('pessimistic_write')
          .where('c.id = :id', { id: channel.id })
          .getOneOrFail();
        if (await this.distribution.activeRollout(manager, channel.id)) {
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

        const creator =
          caller.principal.kind === 'user'
            ? { type: 'user' as const, id: caller.principal.userId }
            : { type: 'api_key' as const, id: caller.principal.apiKeyId };
        if (!entry) {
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
        let rollout = await manager.save(
          manager.create(RolloutEntity, {
            applicationId: application.id,
            channelId: channel.id,
            releaseId: release.id,
            baselineReleaseId: baseline?.id ?? null,
            status: 'running',
            percentageBps: input.percentageBps,
            cohortSalt: randomBytes(16).toString('base64url'),
            createdByType: creator.type,
            createdById: creator.id,
            pausedAt: null,
            completedAt: null,
            endedAt: null,
            endReason: null,
          }),
        );
        await this.audit.record(manager, {
          organizationId: application.organizationId,
          actor: auditActor(caller.principal),
          action: 'rollout.started',
          resourceType: 'rollout',
          resourceId: rollout.id,
          requestId: caller.requestId,
          details: {
            channelId: channel.id,
            releaseId: release.id,
            version: release.version,
            baselineReleaseId: baseline?.id ?? null,
            percentageBps: input.percentageBps,
          },
        });
        if (completesRollout(input.percentageBps)) {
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

  async distributionOf(caller: Caller, channelId: string): Promise<ChannelDistribution> {
    const { channel } = await this.access.requireChannel(
      caller.principal,
      channelId,
      'releases.read',
    );
    return this.dataSource.transaction('REPEATABLE READ', async (manager) => {
      const snapshot = await this.distribution.snapshot(manager, channel.id);
      return {
        channelId: channel.id,
        baseline: snapshot.baseline
          ? { releaseId: snapshot.baseline.id, version: snapshot.baseline.version }
          : null,
        activeRollout:
          snapshot.rollout && snapshot.rolloutRelease
            ? toRollout(snapshot.rollout, snapshot.rolloutRelease.version)
            : null,
      };
    });
  }

  pause(caller: Caller, rolloutId: string): Promise<Rollout> {
    return this.transition(caller, rolloutId, 'pause', {});
  }

  resume(caller: Caller, rolloutId: string): Promise<Rollout> {
    return this.transition(caller, rolloutId, 'resume', {});
  }

  cancel(caller: Caller, rolloutId: string, input: EndRolloutRequest): Promise<Rollout> {
    return this.transition(caller, rolloutId, 'cancel', { reason: input.reason });
  }

  advance(caller: Caller, rolloutId: string, input: AdvanceRolloutRequest): Promise<Rollout> {
    return this.transition(caller, rolloutId, 'advance', { percentageBps: input.percentageBps });
  }

  /**
   * Stop distribution in one channel without revoking the release globally.
   * Cancels the release's active rollout there; the channel baseline falls
   * back to the previous approved release if this one was the baseline.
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
      await manager
        .getRepository(ChannelEntity)
        .createQueryBuilder('c')
        .setLock('pessimistic_write')
        .where('c.id = :id', { id: channel.id })
        .getOneOrFail();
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
      const active = await this.distribution.activeRollout(manager, channel.id, true);
      if (active?.releaseId === releaseId) {
        await manager.update(
          RolloutEntity,
          { id: active.id },
          {
            status: 'cancelled',
            pausedAt: null,
            endedAt: now,
            endReason: 'withdrawn from channel',
          },
        );
      }
      await this.audit.record(manager, {
        organizationId: application.organizationId,
        actor: auditActor(caller.principal),
        action: 'release.withdrawn',
        resourceType: 'channel_release',
        resourceId: entry.id,
        requestId: caller.requestId,
        details: {
          channelId: channel.id,
          releaseId,
          cancelledRolloutId: active?.releaseId === releaseId ? active.id : null,
        },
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
      const { rollout, organizationId } = await this.requireRollout(
        caller,
        rolloutId,
        'releases.publish',
        manager,
      );
      const before = { status: rollout.status, percentageBps: rollout.percentageBps };
      let check: RolloutDenial | null;
      switch (action) {
        case 'pause':
          check = checkPause(rollout.status);
          rollout.status = 'paused';
          rollout.pausedAt = now;
          break;
        case 'resume':
          check = checkResume(rollout.status);
          rollout.status = 'running';
          rollout.pausedAt = null;
          break;
        case 'cancel':
          check = checkCancel(rollout.status);
          rollout.status = 'cancelled';
          rollout.pausedAt = null;
          rollout.endedAt = now;
          rollout.endReason = options.reason ?? null;
          break;
        case 'advance':
          check = checkAdvance(rollout.status, rollout.percentageBps, options.percentageBps ?? -1);
          rollout.percentageBps = options.percentageBps ?? rollout.percentageBps;
          break;
      }
      if (check) {
        throw denial(check);
      }
      let saved = await manager.save(rollout);
      await this.audit.record(manager, {
        organizationId,
        actor: auditActor(caller.principal),
        action: `rollout.${action === 'advance' ? 'advanced' : action === 'cancel' ? 'cancelled' : action === 'pause' ? 'paused' : 'resumed'}`,
        resourceType: 'rollout',
        resourceId: rollout.id,
        requestId: caller.requestId,
        details: {
          before,
          after: { status: saved.status, percentageBps: saved.percentageBps },
          ...(options.reason ? { reason: options.reason } : {}),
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
    rollout.status = 'completed';
    rollout.completedAt = now;
    const saved = await manager.save(rollout);
    await manager.update(
      ChannelReleaseEntity,
      { channelId: rollout.channelId, releaseId: rollout.releaseId },
      { approvedAt: now },
    );
    await this.audit.record(manager, {
      organizationId,
      actor: auditActor(caller.principal),
      action: 'rollout.completed',
      resourceType: 'rollout',
      resourceId: rollout.id,
      requestId: caller.requestId,
      details: { channelId: rollout.channelId, releaseId: rollout.releaseId },
    });
    return saved;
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
