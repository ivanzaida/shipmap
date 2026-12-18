import { Inject, Injectable } from '@nestjs/common';
import type {
  ApplicationDeletion,
  ApplicationRemovedCounts,
  ChannelDeletion,
  OrganizationDeletion,
  StoragePurgeResult,
} from '@shipmap/contracts';
import { ApplicationEntity, ChannelEntity, RolloutEntity } from '@shipmap/database';
import { confirmsDeletion, evaluateChannelDeletion } from '@shipmap/domain';
import type { DataSource, EntityManager } from 'typeorm';
import { AccessService } from '../access/access.service';
import { AuditService } from '../audit/audit.service';
import type { Actor } from '../auth/current.decorator';
import { ApiError } from '../common/api-error';
import { DATA_SOURCE } from '../providers';
import { ARTIFACT_STORAGE, type ArtifactStorage } from '../storage/artifact-storage';
import { purgeApplicationObjects } from '../storage/storage-gc';
import { deleteChannelRows, purgeApplicationRows } from './tenant-purge';

const DENIAL_MESSAGES = {
  default_channel: 'The default channel cannot be deleted; make another channel the default first',
  active_rollout: 'The channel has a scheduled, running or paused rollout; cancel it first',
} as const;

interface DeletedApplication {
  id: string;
  slug: string;
  removed: ApplicationRemovedCounts;
}

/**
 * Deletes channels, applications and organizations (ADR 0019): immediately,
 * in one transaction, after the request echoes the slug. Artifact objects are
 * removed only after the commit; anything left behind is an orphan for
 * `storage:gc`. No outbox events: nothing that could receive one survives.
 */
@Injectable()
export class DeletionService {
  constructor(
    @Inject(DATA_SOURCE) private readonly dataSource: DataSource,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    @Inject(ARTIFACT_STORAGE) private readonly storage: ArtifactStorage,
  ) {}

  async deleteChannel(actor: Actor, channelId: string, confirm: string): Promise<ChannelDeletion> {
    return this.dataSource.transaction(async (manager) => {
      const { channel } = await this.access.requireChannel(
        actor.principal,
        channelId,
        'applications.manage',
        manager,
      );
      this.requireConfirmation(channel.slug, confirm);

      // Lock order channel → rollout, like every rollout path. Re-read the
      // application under the lock: the default channel may have changed.
      await manager.query(`SELECT id FROM channels WHERE id = $1 FOR UPDATE`, [channel.id]);
      const application = await manager.findOneByOrFail(ApplicationEntity, {
        id: channel.applicationId,
      });
      const rollouts = await manager
        .getRepository(RolloutEntity)
        .createQueryBuilder('ro')
        .setLock('pessimistic_write')
        .where('ro.channel_id = :channelId', { channelId: channel.id })
        .getMany();
      const denial = evaluateChannelDeletion({
        isDefault: application.defaultChannelId === channel.id,
        rolloutStatuses: rollouts.map((rollout) => rollout.status),
      });
      if (denial) {
        throw ApiError.conflict(denial, DENIAL_MESSAGES[denial]);
      }
      const defaultChannelId = application.defaultChannelId;
      if (!defaultChannelId) {
        throw ApiError.conflict(
          'no_default_channel',
          'The application has no default channel to move installations to',
        );
      }

      const removed = await deleteChannelRows(manager, channel.id, defaultChannelId);
      await this.audit.record(manager, {
        organizationId: application.organizationId,
        applicationId: application.id,
        actor: { type: 'user', id: actor.principal.userId },
        action: 'channel.deleted',
        resourceType: 'channel',
        resourceId: channel.id,
        requestId: actor.requestId,
        details: {
          applicationId: application.id,
          slug: channel.slug,
          name: channel.name,
          visibility: channel.visibility,
          movedToChannelId: defaultChannelId,
          ...removed,
        },
      });
      return { id: channel.id, slug: channel.slug, movedToChannelId: defaultChannelId, ...removed };
    });
  }

  async deleteApplication(
    actor: Actor,
    applicationId: string,
    confirm: string,
  ): Promise<ApplicationDeletion> {
    const { organizationId, deleted } = await this.dataSource.transaction(async (manager) => {
      const { application } = await this.access.requireApplication(
        actor.principal,
        applicationId,
        'applications.manage',
        manager,
      );
      this.requireConfirmation(application.slug, confirm);
      return {
        organizationId: application.organizationId,
        deleted: await this.purgeApplication(manager, actor, application, null),
      };
    });
    return { ...deleted, storage: await this.purgeObjects(actor, organizationId, deleted.id) };
  }

  async deleteOrganization(
    actor: Actor,
    organizationId: string,
    confirm: string,
  ): Promise<OrganizationDeletion> {
    const { slug, applications, membershipsRemoved } = await this.dataSource.transaction(
      async (manager) => {
        const { organization } = await this.access.requireOrganization(
          actor.principal,
          organizationId,
          'organization.manage',
          manager,
        );
        this.requireConfirmation(organization.slug, confirm);

        // The organization row first: new applications and members wait.
        await manager.query(`SELECT id FROM organizations WHERE id = $1 FOR UPDATE`, [
          organization.id,
        ]);
        const owned = await manager.find(ApplicationEntity, {
          where: { organizationId: organization.id },
          order: { id: 'ASC' },
        });
        const deleted: DeletedApplication[] = [];
        for (const application of owned) {
          deleted.push(
            await this.purgeApplication(manager, actor, application, 'organization_deleted'),
          );
        }
        const memberships = await manager.query<{ n: number }[]>(
          `WITH d AS (DELETE FROM memberships WHERE organization_id = $1 RETURNING 1)
           SELECT count(*)::int AS n FROM d`,
          [organization.id],
        );
        const membershipsRemoved = memberships[0]?.n ?? 0;
        // Audit entries keep the organization id; they have no foreign key.
        await this.audit.record(manager, {
          organizationId: organization.id,
          applicationId: null,
          actor: { type: 'user', id: actor.principal.userId },
          action: 'organization.deleted',
          resourceType: 'organization',
          resourceId: organization.id,
          requestId: actor.requestId,
          details: {
            slug: organization.slug,
            name: organization.name,
            applications: deleted.map((application) => application.slug),
            membershipsRemoved,
          },
        });
        await manager.query(`DELETE FROM organizations WHERE id = $1`, [organization.id]);
        return { slug: organization.slug, applications: deleted, membershipsRemoved };
      },
    );

    const results: OrganizationDeletion['applications'] = [];
    for (const application of applications) {
      results.push({
        ...application,
        storage: await this.purgeObjects(actor, organizationId, application.id),
      });
    }
    return { id: organizationId, slug, applications: results, membershipsRemoved };
  }

  private requireConfirmation(slug: string, confirm: string): void {
    if (!confirmsDeletion(slug, confirm)) {
      throw ApiError.unprocessable(
        'confirmation_mismatch',
        'The confirmation does not match the slug of the resource',
      );
    }
  }

  private async purgeApplication(
    manager: EntityManager,
    actor: Actor,
    application: ApplicationEntity,
    reason: 'organization_deleted' | null,
  ): Promise<DeletedApplication> {
    const channels = await manager.find(ChannelEntity, {
      where: { applicationId: application.id },
      select: { slug: true },
    });
    const removed = await purgeApplicationRows(manager, application.id);
    await this.audit.record(manager, {
      organizationId: application.organizationId,
      applicationId: application.id,
      actor: { type: 'user', id: actor.principal.userId },
      action: 'application.deleted',
      resourceType: 'application',
      resourceId: application.id,
      requestId: actor.requestId,
      details: {
        slug: application.slug,
        name: application.name,
        channels: channels.map((channel) => channel.slug).sort(),
        removed,
        ...(reason ? { reason } : {}),
      },
    });
    return { id: application.id, slug: application.slug, removed };
  }

  /** Runs after the commit: no row refers to these objects any more. */
  private async purgeObjects(
    actor: Actor,
    organizationId: string,
    applicationId: string,
  ): Promise<StoragePurgeResult> {
    const result = await purgeApplicationObjects(this.storage, applicationId);
    await this.dataSource.transaction((manager) =>
      this.audit.record(manager, {
        organizationId,
        applicationId: applicationId,
        actor: { type: 'user', id: actor.principal.userId },
        action: 'storage.application_purged',
        resourceType: 'application',
        resourceId: applicationId,
        requestId: actor.requestId,
        details: { ...result },
      }),
    );
    return result;
  }
}
