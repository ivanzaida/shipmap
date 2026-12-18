import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type {
  AssignInstallationChannelRequest,
  Installation,
  Page,
  InstallationQuery,
  RegisterInstallationRequest,
  RegisterInstallationResponse,
} from '@shipmap/contracts';
import { ApplicationEntity, ChannelEntity, InstallationEntity } from '@shipmap/database';
import { parseVersion } from '@shipmap/domain';
import type { DataSource } from 'typeorm';
import { AccessService } from '../access/access.service';
import { AuditService } from '../audit/audit.service';
import type { Actor } from '../auth/current.decorator';
import type { InstallationPrincipal } from '../auth/principal';
import { RATE_LIMITER, type RateLimiter } from '../auth/rate-limiter';
import { ApiError } from '../common/api-error';
import { toInstallation } from '../common/mappers';
import { decodeCursor, toPage } from '../common/pagination';
import { formatToken, parseToken } from '../common/prefixed-token';
import { constantTimeEqualHex, generateSecret, sha256Hex } from '../common/secrets';
import type { ApiEnv } from '../config/env';
import { API_CONFIG, CLOCK, DATA_SOURCE, type Clock } from '../providers';

/**
 * Installation registration and administration. Registration is public and
 * abuse-prone, so it is rate limited per client IP and application, requires
 * the application to allow it, and may select only public channels.
 */
@Injectable()
export class InstallationsService {
  constructor(
    @Inject(DATA_SOURCE) private readonly dataSource: DataSource,
    @Inject(API_CONFIG) private readonly config: ApiEnv,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(RATE_LIMITER) private readonly rateLimiter: RateLimiter,
    private readonly access: AccessService,
    private readonly audit: AuditService,
  ) {}

  async register(
    input: RegisterInstallationRequest,
    clientIp: string,
  ): Promise<RegisterInstallationResponse> {
    const allowed = await this.rateLimiter.consume(
      `register:${input.applicationId}:${clientIp}`,
      this.config.REGISTRATION_RATE_LIMIT_PER_HOUR,
      3600,
    );
    if (!allowed) {
      throw ApiError.rateLimited();
    }
    if (!parseVersion(input.currentVersion)) {
      throw ApiError.validation([{ path: 'currentVersion', message: 'must be strict SemVer' }]);
    }
    const application = await this.dataSource.manager.findOneBy(ApplicationEntity, {
      id: input.applicationId,
    });
    if (!application) {
      throw ApiError.notFound('Application');
    }
    if (!application.registrationEnabled) {
      throw ApiError.forbidden(
        'registration_disabled',
        'This application does not accept new installations',
      );
    }

    let channel: ChannelEntity | null;
    if (input.channel !== undefined) {
      channel = await this.dataSource.manager.findOneBy(ChannelEntity, {
        applicationId: application.id,
        slug: input.channel,
      });
      const isDefault = channel !== null && channel.id === application.defaultChannelId;
      if (!channel || (channel.visibility !== 'public' && !isDefault)) {
        // Same answer for missing and private channels: private channel names
        // are not discoverable through the public endpoint.
        throw ApiError.unprocessable(
          'channel_not_selectable',
          'The channel does not exist or cannot be chosen by clients',
        );
      }
    } else {
      channel = application.defaultChannelId
        ? await this.dataSource.manager.findOneBy(ChannelEntity, {
            id: application.defaultChannelId,
          })
        : null;
      if (!channel) {
        throw ApiError.conflict('no_default_channel', 'The application has no default channel');
      }
    }

    const id = randomUUID();
    const secret = generateSecret();
    const now = this.clock.now();
    await this.dataSource.manager.insert(InstallationEntity, {
      id,
      applicationId: application.id,
      organizationId: application.organizationId,
      channelId: channel.id,
      credentialHash: sha256Hex(secret),
      platform: input.platform,
      arch: input.arch,
      packageType: input.packageType,
      currentVersion: input.currentVersion,
      sdkVersion: input.sdkVersion ?? null,
      lastSeenAt: now,
    });
    return {
      installationId: id,
      credential: formatToken('smi', id, secret),
      channel: { id: channel.id, slug: channel.slug },
    };
  }

  async authenticate(token: string): Promise<InstallationPrincipal | null> {
    const parsed = parseToken('smi', token);
    if (!parsed) {
      return null;
    }
    const installation = await this.dataSource.manager.findOneBy(InstallationEntity, {
      id: parsed.id,
    });
    if (
      !installation ||
      !constantTimeEqualHex(installation.credentialHash, sha256Hex(parsed.secret))
    ) {
      return null;
    }
    return {
      kind: 'installation',
      installationId: installation.id,
      applicationId: installation.applicationId,
    };
  }

  async list(
    actor: Actor,
    applicationId: string,
    query: InstallationQuery,
  ): Promise<Page<Installation>> {
    await this.access.requireApplication(actor.principal, applicationId, 'metrics.read');
    const cursor = decodeCursor(query.cursor);
    const builder = this.dataSource
      .getRepository(InstallationEntity)
      .createQueryBuilder('i')
      .where('i.application_id = :applicationId', { applicationId })
      .orderBy('i.created_at', 'ASC')
      .addOrderBy('i.id', 'ASC')
      .limit(query.limit + 1);
    if (cursor) {
      builder.andWhere('(i.created_at, i.id) > (:t, :i)', { t: cursor.createdAt, i: cursor.id });
    }
    if (query.platform) {
      builder.andWhere('i.platform = :platform', { platform: query.platform });
    }
    if (query.channelId) {
      builder.andWhere('i.channel_id = :channelId', { channelId: query.channelId });
    }
    if (query.version) {
      builder.andWhere('i.current_version = :version', { version: query.version });
    }
    if (query.id) {
      // Still scoped to this application: another application's ID matches nothing.
      builder.andWhere('i.id = :id', { id: query.id });
    }
    return toPage(await builder.getMany(), query.limit, toInstallation);
  }

  /** Administrator assignment is the only way into a private channel. */
  async assignChannel(
    actor: Actor,
    installationId: string,
    input: AssignInstallationChannelRequest,
  ): Promise<Installation> {
    return this.dataSource.transaction(async (manager) => {
      const installation = await manager.findOneBy(InstallationEntity, { id: installationId });
      if (!installation) {
        throw ApiError.notFound('Installation');
      }
      const { application } = await this.access.requireApplication(
        actor.principal,
        installation.applicationId,
        'applications.manage',
        manager,
        'Installation',
      );
      const channel = await manager.findOneBy(ChannelEntity, {
        id: input.channelId,
        applicationId: application.id,
      });
      if (!channel) {
        throw ApiError.validation([
          { path: 'channelId', message: 'must be a channel of the installation application' },
        ]);
      }
      const before = installation.channelId;
      installation.channelId = channel.id;
      const saved = await manager.save(installation);
      await this.audit.record(manager, {
        organizationId: application.organizationId,
        applicationId: application.id,
        actor: { type: 'user', id: actor.principal.userId },
        action: 'installation.channel_assigned',
        resourceType: 'installation',
        resourceId: installation.id,
        requestId: actor.requestId,
        details: { before: { channelId: before }, after: { channelId: channel.id } },
      });
      return toInstallation(saved);
    });
  }

  /** Deletes an installation and its credential (data minimization). */
  async remove(actor: Actor, installationId: string): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const installation = await manager.findOneBy(InstallationEntity, { id: installationId });
      if (!installation) {
        throw ApiError.notFound('Installation');
      }
      const { application } = await this.access.requireApplication(
        actor.principal,
        installation.applicationId,
        'applications.manage',
        manager,
        'Installation',
      );
      await manager.delete(InstallationEntity, { id: installation.id });
      await this.audit.record(manager, {
        organizationId: application.organizationId,
        applicationId: application.id,
        actor: { type: 'user', id: actor.principal.userId },
        action: 'installation.deleted',
        resourceType: 'installation',
        resourceId: installation.id,
        requestId: actor.requestId,
        details: {},
      });
    });
  }
}
