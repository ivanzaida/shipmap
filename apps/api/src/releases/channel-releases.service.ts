import { Inject, Injectable } from '@nestjs/common';
import type { ChannelRelease, PromoteReleaseRequest } from '@shipmap/contracts';
import { ChannelReleaseEntity, ReleaseEntity, recordHeadRefreshNeeded } from '@shipmap/database';
import { compareVersions } from '@shipmap/domain';
import type { DataSource } from 'typeorm';
import { AccessService } from '../access/access.service';
import { auditActor } from '../audit/actor';
import { AuditService } from '../audit/audit.service';
import type { Caller } from '../auth/current.decorator';
import { ApiError } from '../common/api-error';
import { toChannelRelease } from '../common/mappers';
import { CLOCK, DATA_SOURCE, type Clock } from '../providers';

/**
 * Channel membership of published releases. Promotion reuses the immutable
 * release and artifacts; nothing is re-uploaded. Rollout policy, baselines
 * and withdrawal arrive with the client protocol in M3.
 */
@Injectable()
export class ChannelReleasesService {
  constructor(
    @Inject(DATA_SOURCE) private readonly dataSource: DataSource,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly access: AccessService,
    private readonly audit: AuditService,
  ) {}

  /** All releases ever promoted into the channel, highest version first. */
  async list(caller: Caller, channelId: string): Promise<ChannelRelease[]> {
    const { channel } = await this.access.requireChannel(
      caller.principal,
      channelId,
      'releases.read',
    );
    const rows = await this.load(channel.id);
    return rows.map(({ entry, release }) => toChannelRelease(entry, release));
  }

  /**
   * The releases of a channel that may be offered to clients at all. Revoked
   * and withdrawn releases never appear here; M3 update selection builds on
   * this set and adds rollout eligibility.
   */
  async offerable(channelId: string): Promise<ReleaseEntity[]> {
    const rows = await this.load(channelId);
    return rows
      .filter(({ entry, release }) => release.status === 'published' && entry.withdrawnAt === null)
      .map(({ release }) => release);
  }

  async promote(
    caller: Caller,
    channelId: string,
    input: PromoteReleaseRequest,
  ): Promise<ChannelRelease> {
    return this.dataSource.transaction(async (manager) => {
      const { channel, application } = await this.access.requireChannel(
        caller.principal,
        channelId,
        'releases.publish',
        manager,
      );
      const release = await manager
        .getRepository(ReleaseEntity)
        .createQueryBuilder('r')
        .setLock('pessimistic_read')
        .where('r.id = :id AND r.application_id = :applicationId', {
          id: input.releaseId,
          applicationId: application.id,
        })
        .getOne();
      if (!release) {
        throw ApiError.notFound('Release');
      }
      if (release.status !== 'published') {
        throw ApiError.conflict(
          'release_not_published',
          release.status === 'revoked'
            ? 'Revoked releases cannot be promoted'
            : 'Publish the release before promoting it',
        );
      }
      const existing = await manager.findOneBy(ChannelReleaseEntity, {
        channelId: channel.id,
        releaseId: release.id,
      });
      if (existing) {
        if (existing.withdrawnAt) {
          throw ApiError.conflict(
            'release_withdrawn',
            'The release was withdrawn from this channel and cannot be re-promoted',
          );
        }
        return toChannelRelease(existing, release);
      }
      const entry = await manager.save(
        manager.create(ChannelReleaseEntity, {
          channelId: channel.id,
          releaseId: release.id,
          applicationId: application.id,
          promotedByType: caller.principal.kind === 'user' ? 'user' : 'api_key',
          promotedById:
            caller.principal.kind === 'user' ? caller.principal.userId : caller.principal.apiKeyId,
          withdrawnAt: null,
        }),
      );
      await recordHeadRefreshNeeded(
        manager,
        channel,
        'promoted',
        release,
        this.clock.now(),
        caller.principal.kind === 'user'
          ? { type: 'user', id: caller.principal.userId }
          : { type: 'api_key', id: caller.principal.apiKeyId },
      );
      await this.audit.record(manager, {
        organizationId: application.organizationId,
        applicationId: application.id,
        actor: auditActor(caller.principal),
        action: 'release.promoted',
        resourceType: 'channel_release',
        resourceId: entry.id,
        requestId: caller.requestId,
        details: { channelId: channel.id, releaseId: release.id, version: release.version },
      });
      return toChannelRelease(entry, release);
    });
  }

  private async load(
    channelId: string,
  ): Promise<{ entry: ChannelReleaseEntity; release: ReleaseEntity }[]> {
    const entries = await this.dataSource.manager.find(ChannelReleaseEntity, {
      where: { channelId },
    });
    if (entries.length === 0) {
      return [];
    }
    const releases = await this.dataSource
      .getRepository(ReleaseEntity)
      .createQueryBuilder('r')
      .where('r.id IN (:...ids)', { ids: entries.map((entry) => entry.releaseId) })
      .getMany();
    const byId = new Map(releases.map((release) => [release.id, release]));
    return entries
      .map((entry) => {
        const release = byId.get(entry.releaseId);
        if (!release) {
          throw new Error(`Channel release ${entry.id} references a missing release`);
        }
        return { entry, release };
      })
      .sort((a, b) => compareVersions(b.release.version, a.release.version));
  }
}
