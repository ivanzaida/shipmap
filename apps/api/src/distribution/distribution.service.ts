import { Injectable } from '@nestjs/common';
import { ArchSchema, PackageTypeSchema, PlatformSchema } from '@shipmap/contracts';
import {
  ArtifactEntity,
  ChannelReleaseEntity,
  ReleaseEntity,
  RolloutEntity,
} from '@shipmap/database';
import { channelBaseline, type ArtifactTarget, type SelectableRelease } from '@shipmap/domain';
import { In, type EntityManager } from 'typeorm';

export interface ChannelSnapshot {
  historyCandidates: ReleaseEntity[];
  baseline: ReleaseEntity | null;
  rollout: RolloutEntity | null;
  rolloutRelease: ReleaseEntity | null;
  rolloutWithdrawn: boolean;
}

/**
 * Reads a channel's distribution state. The baseline is derived, not stored:
 * the highest-version release that a completed rollout approved in the
 * channel and that is still published and not withdrawn. Revoking or
 * withdrawing the baseline therefore falls back to the previous approved
 * release, or to "no update" when none is left (HANDOVER §7).
 */
@Injectable()
export class DistributionService {
  async baseline(
    manager: EntityManager,
    channelId: string,
    permitted: ReadonlySet<string> | null = null,
  ): Promise<ReleaseEntity | null> {
    return (await this.approved(manager, channelId, permitted)).baseline;
  }

  private async approved(
    manager: EntityManager,
    channelId: string,
    permitted: ReadonlySet<string> | null,
    target?: ArtifactTarget,
  ) {
    const query = manager
      .getRepository(ReleaseEntity)
      .createQueryBuilder('r')
      .innerJoin(ChannelReleaseEntity, 'cr', 'cr.release_id = r.id')
      .where('cr.channel_id = :channelId', { channelId })
      .andWhere('cr.approved_at IS NOT NULL')
      .andWhere('cr.withdrawn_at IS NULL')
      .andWhere("r.status = 'published'");
    // A missing target excludes history entries but must never change the baseline.
    if (target) {
      query
        .leftJoin(
          ArtifactEntity,
          'a',
          "a.release_id = r.id AND a.status = 'finalized' AND a.platform = :platform " +
            'AND a.arch = :arch AND a.package_type = :packageType',
          { ...target },
        )
        .addSelect('a.release_id', 'matched_release');
    }
    const { entities: releases, raw } = await query.getRawAndEntities<{
      matched_release?: string | null;
    }>();
    const matches = new Set(raw.map((row) => row.matched_release));
    const baseline =
      channelBaseline(
        releases.map((release) => ({ releaseId: release.id, version: release.version, release })),
        permitted,
      )?.release ?? null;
    return {
      baseline,
      historyCandidates: target ? releases.filter((r) => matches.has(r.id)) : [],
    };
  }

  async activeRollout(
    manager: EntityManager,
    channelId: string,
    lock = false,
  ): Promise<RolloutEntity | null> {
    const query = manager
      .getRepository(RolloutEntity)
      .createQueryBuilder('ro')
      .where('ro.channel_id = :channelId', { channelId })
      .andWhere("ro.status IN ('running', 'paused')");
    if (lock) {
      query.setLock('pessimistic_write');
    }
    return query.getOne();
  }

  /** The rollout occupying the channel's single slot: scheduled, running or paused. */
  async slotHolder(
    manager: EntityManager,
    channelId: string,
    lock = false,
  ): Promise<RolloutEntity | null> {
    const query = manager
      .getRepository(RolloutEntity)
      .createQueryBuilder('ro')
      .where('ro.channel_id = :channelId', { channelId })
      .andWhere("ro.status IN ('scheduled', 'running', 'paused')");
    if (lock) {
      query.setLock('pessimistic_write');
    }
    return query.getOne();
  }

  /**
   * `permitted`: the signed head's release IDs in freshness mode `enforce`
   * (ADR 0021); the baseline is then the highest approved release it lists.
   */
  async snapshot(
    manager: EntityManager,
    channelId: string,
    permitted: ReadonlySet<string> | null = null,
    historyTarget?: ArtifactTarget,
  ): Promise<ChannelSnapshot> {
    const [approved, rollout] = await Promise.all([
      this.approved(manager, channelId, permitted, historyTarget),
      this.activeRollout(manager, channelId),
    ]);
    if (!rollout) {
      return { ...approved, rollout: null, rolloutRelease: null, rolloutWithdrawn: false };
    }
    const [rolloutRelease, entry] = await Promise.all([
      manager.findOneByOrFail(ReleaseEntity, { id: rollout.releaseId }),
      manager.findOneBy(ChannelReleaseEntity, { channelId, releaseId: rollout.releaseId }),
    ]);
    return {
      ...approved,
      rollout,
      rolloutRelease,
      rolloutWithdrawn: entry?.withdrawnAt !== null && entry?.withdrawnAt !== undefined,
    };
  }

  /** Finalized artifact targets per release. */
  async targets(
    manager: EntityManager,
    releaseIds: string[],
  ): Promise<Map<string, ArtifactTarget[]>> {
    const result = new Map<string, ArtifactTarget[]>(releaseIds.map((id) => [id, []]));
    if (releaseIds.length === 0) {
      return result;
    }
    const artifacts = await manager.find(ArtifactEntity, {
      where: { releaseId: In(releaseIds), status: 'finalized' },
    });
    for (const artifact of artifacts) {
      result.get(artifact.releaseId)?.push({
        platform: PlatformSchema.parse(artifact.platform),
        arch: ArchSchema.parse(artifact.arch),
        packageType: PackageTypeSchema.parse(artifact.packageType),
      });
    }
    return result;
  }

  selectable(
    release: ReleaseEntity,
    withdrawn: boolean,
    targets: Map<string, ArtifactTarget[]>,
  ): SelectableRelease {
    return {
      releaseId: release.id,
      version: release.version,
      status: release.status,
      withdrawn,
      targets: targets.get(release.id) ?? [],
    };
  }
}
