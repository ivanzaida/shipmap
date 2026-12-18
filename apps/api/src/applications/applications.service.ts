import { Inject, Injectable } from '@nestjs/common';
import type {
  Application,
  Channel,
  CreateApplicationRequest,
  CreateChannelRequest,
  Page,
  PageQuery,
  UpdateApplicationRequest,
  UpdateChannelRequest,
} from '@shipmap/contracts';
import { ApplicationEntity, ChannelEntity } from '@shipmap/database';
import type { DataSource } from 'typeorm';
import { AccessService } from '../access/access.service';
import { AuditService } from '../audit/audit.service';
import type { Actor } from '../auth/current.decorator';
import { ApiError } from '../common/api-error';
import { uniqueViolation } from '../common/db-errors';
import { toApplication, toChannel } from '../common/mappers';
import { decodeCursor, toPage } from '../common/pagination';
import { DATA_SOURCE } from '../providers';

/** Every new application starts with this channel as its default. */
const DEFAULT_CHANNEL = { slug: 'stable', name: 'Stable', visibility: 'public' } as const;

@Injectable()
export class ApplicationsService {
  constructor(
    @Inject(DATA_SOURCE) private readonly dataSource: DataSource,
    private readonly access: AccessService,
    private readonly audit: AuditService,
  ) {}

  async list(actor: Actor, organizationId: string, query: PageQuery): Promise<Page<Application>> {
    await this.access.requireOrganization(actor.principal, organizationId, 'applications.read');
    const cursor = decodeCursor(query.cursor);
    const builder = this.dataSource
      .getRepository(ApplicationEntity)
      .createQueryBuilder('a')
      .where('a.organization_id = :organizationId', { organizationId })
      .orderBy('a.created_at', 'ASC')
      .addOrderBy('a.id', 'ASC')
      .limit(query.limit + 1);
    if (cursor) {
      builder.andWhere('(a.created_at, a.id) > (:t, :i)', { t: cursor.createdAt, i: cursor.id });
    }
    return toPage(await builder.getMany(), query.limit, toApplication);
  }

  async create(
    actor: Actor,
    organizationId: string,
    input: CreateApplicationRequest,
  ): Promise<Application> {
    try {
      return await this.dataSource.transaction(async (manager) => {
        await this.access.requireOrganization(
          actor.principal,
          organizationId,
          'applications.manage',
          manager,
        );
        const application = await manager.save(
          manager.create(ApplicationEntity, {
            organizationId,
            slug: input.slug,
            name: input.name,
            registrationEnabled: input.registrationEnabled,
            defaultChannelId: null,
          }),
        );
        const channel = await manager.save(
          manager.create(ChannelEntity, { applicationId: application.id, ...DEFAULT_CHANNEL }),
        );
        application.defaultChannelId = channel.id;
        const saved = await manager.save(application);
        await this.audit.record(manager, {
          organizationId,
          applicationId: saved.id,
          actor: { type: 'user', id: actor.principal.userId },
          action: 'application.created',
          resourceType: 'application',
          resourceId: saved.id,
          requestId: actor.requestId,
          details: {
            slug: saved.slug,
            name: saved.name,
            registrationEnabled: saved.registrationEnabled,
            defaultChannelId: channel.id,
          },
        });
        return toApplication(saved);
      });
    } catch (error) {
      if (uniqueViolation(error) === 'UQ_applications_organization_slug') {
        throw ApiError.conflict('slug_taken', 'Application slug is already in use');
      }
      throw error;
    }
  }

  async get(actor: Actor, applicationId: string): Promise<Application> {
    const { application } = await this.access.requireApplication(
      actor.principal,
      applicationId,
      'applications.read',
    );
    return toApplication(application);
  }

  async update(
    actor: Actor,
    applicationId: string,
    input: UpdateApplicationRequest,
  ): Promise<Application> {
    return this.dataSource.transaction(async (manager) => {
      const { application } = await this.access.requireApplication(
        actor.principal,
        applicationId,
        'applications.manage',
        manager,
      );
      const before = {
        name: application.name,
        registrationEnabled: application.registrationEnabled,
        updateReportingEnabled: application.updateReportingEnabled,
        freshnessMode: application.freshnessMode,
        defaultChannelId: application.defaultChannelId,
      };
      if (input.defaultChannelId !== undefined) {
        const channel = await manager.findOneBy(ChannelEntity, {
          id: input.defaultChannelId,
          applicationId: application.id,
        });
        if (!channel) {
          throw ApiError.validation([
            { path: 'defaultChannelId', message: 'must be a channel of this application' },
          ]);
        }
        application.defaultChannelId = channel.id;
      }
      if (input.name !== undefined) {
        application.name = input.name;
      }
      if (input.registrationEnabled !== undefined) {
        application.registrationEnabled = input.registrationEnabled;
      }
      if (input.updateReportingEnabled !== undefined) {
        application.updateReportingEnabled = input.updateReportingEnabled;
      }
      if (input.freshnessMode !== undefined) {
        // Server behavior only (ADR 0021); clients pin their own policy.
        application.freshnessMode = input.freshnessMode;
      }
      const saved = await manager.save(application);
      await this.audit.record(manager, {
        organizationId: application.organizationId,
        applicationId: application.id,
        actor: { type: 'user', id: actor.principal.userId },
        action: 'application.updated',
        resourceType: 'application',
        resourceId: application.id,
        requestId: actor.requestId,
        details: {
          before,
          after: {
            name: saved.name,
            registrationEnabled: saved.registrationEnabled,
            updateReportingEnabled: saved.updateReportingEnabled,
            freshnessMode: saved.freshnessMode,
            defaultChannelId: saved.defaultChannelId,
          },
        },
      });
      return toApplication(saved);
    });
  }

  async listChannels(
    actor: Actor,
    applicationId: string,
    query: PageQuery,
  ): Promise<Page<Channel>> {
    await this.access.requireApplication(actor.principal, applicationId, 'applications.read');
    const cursor = decodeCursor(query.cursor);
    const builder = this.dataSource
      .getRepository(ChannelEntity)
      .createQueryBuilder('c')
      .where('c.application_id = :applicationId', { applicationId })
      .orderBy('c.created_at', 'ASC')
      .addOrderBy('c.id', 'ASC')
      .limit(query.limit + 1);
    if (cursor) {
      builder.andWhere('(c.created_at, c.id) > (:t, :i)', { t: cursor.createdAt, i: cursor.id });
    }
    return toPage(await builder.getMany(), query.limit, toChannel);
  }

  async createChannel(
    actor: Actor,
    applicationId: string,
    input: CreateChannelRequest,
  ): Promise<Channel> {
    try {
      return await this.dataSource.transaction(async (manager) => {
        const { application } = await this.access.requireApplication(
          actor.principal,
          applicationId,
          'applications.manage',
          manager,
        );
        const channel = await manager.save(
          manager.create(ChannelEntity, {
            applicationId: application.id,
            slug: input.slug,
            name: input.name,
            visibility: input.visibility,
          }),
        );
        await this.audit.record(manager, {
          organizationId: application.organizationId,
          applicationId: application.id,
          actor: { type: 'user', id: actor.principal.userId },
          action: 'channel.created',
          resourceType: 'channel',
          resourceId: channel.id,
          requestId: actor.requestId,
          details: {
            applicationId: application.id,
            slug: channel.slug,
            name: channel.name,
            visibility: channel.visibility,
          },
        });
        return toChannel(channel);
      });
    } catch (error) {
      if (uniqueViolation(error) === 'UQ_channels_application_slug') {
        throw ApiError.conflict('slug_taken', 'Channel slug is already in use');
      }
      throw error;
    }
  }

  async updateChannel(
    actor: Actor,
    channelId: string,
    input: UpdateChannelRequest,
  ): Promise<Channel> {
    return this.dataSource.transaction(async (manager) => {
      const { channel, application } = await this.access.requireChannel(
        actor.principal,
        channelId,
        'applications.manage',
        manager,
      );
      const before = { name: channel.name, visibility: channel.visibility };
      if (input.name !== undefined) {
        channel.name = input.name;
      }
      if (input.visibility !== undefined) {
        channel.visibility = input.visibility;
      }
      const saved = await manager.save(channel);
      await this.audit.record(manager, {
        organizationId: application.organizationId,
        applicationId: application.id,
        actor: { type: 'user', id: actor.principal.userId },
        action: 'channel.updated',
        resourceType: 'channel',
        resourceId: channel.id,
        requestId: actor.requestId,
        details: { before, after: { name: saved.name, visibility: saved.visibility } },
      });
      return toChannel(saved);
    });
  }

  async getChannel(actor: Actor, channelId: string): Promise<Channel> {
    const { channel } = await this.access.requireChannel(
      actor.principal,
      channelId,
      'applications.read',
    );
    return toChannel(channel);
  }
}
