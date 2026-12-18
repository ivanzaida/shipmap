import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  WebhookEventTypeSchema,
  type CreateWebhookRequest,
  type Page,
  type PageQuery,
  type UpdateWebhookRequest,
  type WebhookDelivery,
  type WebhookEndpoint,
  type WebhookSecretResponse,
} from '@shipmap/contracts';
import {
  WebhookDeliveryEntity,
  WebhookEndpointEntity,
  type WebhookEventBody,
} from '@shipmap/database';
import { WEBHOOK_PING_EVENT } from '@shipmap/domain';
import type { DataSource, EntityManager } from 'typeorm';
import { AccessService } from '../access/access.service';
import { AuditService } from '../audit/audit.service';
import type { Actor } from '../auth/current.decorator';
import { ApiError } from '../common/api-error';
import { decodeCursor, toPage } from '../common/pagination';
import { generateSecret } from '../common/secrets';
import type { ApiEnv } from '../config/env';
import { RATE_LIMITER, type RateLimiter } from '../auth/rate-limiter';
import { API_CONFIG, CLOCK, DATA_SOURCE, type Clock } from '../providers';
import { webhookUrlProblem } from './webhook-url';

export const MAX_WEBHOOKS_PER_APPLICATION = 10;

function toEndpoint(entity: WebhookEndpointEntity): WebhookEndpoint {
  return {
    id: entity.id,
    applicationId: entity.applicationId,
    url: entity.url,
    description: entity.description,
    eventTypes: entity.eventTypes.flatMap((type) => {
      const parsed = WebhookEventTypeSchema.safeParse(type);
      return parsed.success ? [parsed.data] : [];
    }),
    enabled: entity.enabled,
    createdAt: entity.createdAt.toISOString(),
    updatedAt: entity.updatedAt.toISOString(),
  };
}

function toDelivery(entity: WebhookDeliveryEntity): WebhookDelivery {
  return {
    id: entity.id,
    eventId: entity.eventId,
    eventType: entity.eventType,
    status: entity.status,
    attempts: entity.attempts,
    lastStatusCode: entity.lastStatusCode,
    lastError: entity.lastError,
    nextAttemptAt: entity.nextAttemptAt?.toISOString() ?? null,
    lastAttemptAt: entity.lastAttemptAt?.toISOString() ?? null,
    deliveredAt: entity.deliveredAt?.toISOString() ?? null,
    createdAt: entity.createdAt.toISOString(),
  };
}

/** Host only: webhook URLs often embed tokens (e.g. chat incoming hooks). */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'invalid';
  }
}

const newSecret = (): string => `whsec_${generateSecret()}`;

/**
 * Outbound webhook endpoints of an application (ADR 0011). Managed by owners
 * and admins with a user session; secrets are shown only at creation and
 * rotation.
 */
@Injectable()
export class WebhooksService {
  constructor(
    @Inject(DATA_SOURCE) private readonly dataSource: DataSource,
    @Inject(API_CONFIG) private readonly config: ApiEnv,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(RATE_LIMITER) private readonly rateLimiter: RateLimiter,
    private readonly access: AccessService,
    private readonly audit: AuditService,
  ) {}

  async list(actor: Actor, applicationId: string): Promise<WebhookEndpoint[]> {
    await this.access.requireApplication(actor.principal, applicationId, 'applications.manage');
    const rows = await this.dataSource.manager.find(WebhookEndpointEntity, {
      where: { applicationId },
      order: { createdAt: 'ASC', id: 'ASC' },
    });
    return rows.map(toEndpoint);
  }

  async create(
    actor: Actor,
    applicationId: string,
    input: CreateWebhookRequest,
  ): Promise<WebhookSecretResponse> {
    this.assertUrl(input.url);
    return this.dataSource.transaction(async (manager) => {
      const { application } = await this.access.requireApplication(
        actor.principal,
        applicationId,
        'applications.manage',
        manager,
      );
      await manager.query('SELECT id FROM applications WHERE id = $1 FOR UPDATE', [application.id]);
      const count = await manager.countBy(WebhookEndpointEntity, { applicationId });
      if (count >= MAX_WEBHOOKS_PER_APPLICATION) {
        throw ApiError.conflict(
          'webhook_limit_reached',
          `An application can have at most ${MAX_WEBHOOKS_PER_APPLICATION} webhooks`,
        );
      }
      const secret = newSecret();
      const saved = await manager.save(
        manager.create(WebhookEndpointEntity, {
          organizationId: application.organizationId,
          applicationId,
          url: input.url,
          description: input.description ?? null,
          eventTypes: input.eventTypes,
          secret,
          enabled: true,
          createdByUserId: actor.principal.userId,
        }),
      );
      await this.audit.record(manager, {
        organizationId: application.organizationId,
        applicationId: application.id,
        actor: { type: 'user', id: actor.principal.userId },
        action: 'webhook.created',
        resourceType: 'webhook',
        resourceId: saved.id,
        requestId: actor.requestId,
        details: { applicationId, host: hostOf(saved.url), eventTypes: saved.eventTypes },
      });
      return { endpoint: toEndpoint(saved), secret };
    });
  }

  async update(
    actor: Actor,
    webhookId: string,
    input: UpdateWebhookRequest,
  ): Promise<WebhookEndpoint> {
    if (input.url !== undefined) {
      this.assertUrl(input.url);
    }
    return this.dataSource.transaction(async (manager) => {
      const endpoint = await this.requireEndpoint(manager, actor, webhookId);
      const before = {
        host: hostOf(endpoint.url),
        eventTypes: endpoint.eventTypes,
        enabled: endpoint.enabled,
      };
      if (input.url !== undefined) endpoint.url = input.url;
      if (input.description !== undefined) endpoint.description = input.description;
      if (input.eventTypes !== undefined) endpoint.eventTypes = input.eventTypes;
      if (input.enabled !== undefined) endpoint.enabled = input.enabled;
      const saved = await manager.save(endpoint);
      await this.audit.record(manager, {
        organizationId: saved.organizationId,
        applicationId: saved.applicationId,
        actor: { type: 'user', id: actor.principal.userId },
        action: 'webhook.updated',
        resourceType: 'webhook',
        resourceId: saved.id,
        requestId: actor.requestId,
        details: {
          before,
          after: { host: hostOf(saved.url), eventTypes: saved.eventTypes, enabled: saved.enabled },
        },
      });
      return toEndpoint(saved);
    });
  }

  async remove(actor: Actor, webhookId: string): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const endpoint = await this.requireEndpoint(manager, actor, webhookId);
      await manager.delete(WebhookEndpointEntity, { id: endpoint.id });
      await this.audit.record(manager, {
        organizationId: endpoint.organizationId,
        applicationId: endpoint.applicationId,
        actor: { type: 'user', id: actor.principal.userId },
        action: 'webhook.deleted',
        resourceType: 'webhook',
        resourceId: endpoint.id,
        requestId: actor.requestId,
        details: { applicationId: endpoint.applicationId, host: hostOf(endpoint.url) },
      });
    });
  }

  async rotateSecret(actor: Actor, webhookId: string): Promise<WebhookSecretResponse> {
    return this.dataSource.transaction(async (manager) => {
      const endpoint = await this.requireEndpoint(manager, actor, webhookId);
      const secret = newSecret();
      endpoint.secret = secret;
      const saved = await manager.save(endpoint);
      await this.audit.record(manager, {
        organizationId: saved.organizationId,
        applicationId: saved.applicationId,
        actor: { type: 'user', id: actor.principal.userId },
        action: 'webhook.secret_rotated',
        resourceType: 'webhook',
        resourceId: saved.id,
        requestId: actor.requestId,
        details: { applicationId: saved.applicationId },
      });
      return { endpoint: toEndpoint(saved), secret };
    });
  }

  async deliveries(
    actor: Actor,
    webhookId: string,
    query: PageQuery,
  ): Promise<Page<WebhookDelivery>> {
    const endpoint = await this.requireEndpoint(this.dataSource.manager, actor, webhookId);
    const cursor = decodeCursor(query.cursor);
    const builder = this.dataSource
      .getRepository(WebhookDeliveryEntity)
      .createQueryBuilder('d')
      .where('d.endpoint_id = :id', { id: endpoint.id })
      .orderBy('d.created_at', 'DESC')
      .addOrderBy('d.id', 'DESC')
      .take(query.limit + 1);
    if (cursor) {
      builder.andWhere('(d.created_at, d.id) < (:t, :i)', { t: cursor.createdAt, i: cursor.id });
    }
    return toPage(await builder.getMany(), query.limit, toDelivery);
  }

  /** Queues a `webhook.ping` delivery; the worker sends it on its next run. */
  async ping(actor: Actor, webhookId: string): Promise<WebhookDelivery> {
    const endpoint = await this.requireEndpoint(this.dataSource.manager, actor, webhookId);
    // Each ping is a request to an address of the caller's choosing; bound it.
    const pingKey = `webhook-ping:${endpoint.id}`;
    const allowed = await this.rateLimiter.consume(
      pingKey,
      this.config.WEBHOOK_PING_RATE_LIMIT_PER_HOUR,
      3600,
    );
    if (!allowed) {
      const retryAfter = await this.rateLimiter.secondsUntilReset(pingKey);
      throw ApiError.rateLimited(
        'rate_limited',
        'Too many test deliveries for this webhook; try again later',
        retryAfter ?? undefined,
      );
    }
    const now = this.clock.now();
    const eventId = randomUUID();
    const body: WebhookEventBody = {
      id: eventId,
      type: WEBHOOK_PING_EVENT,
      occurredAt: now.toISOString(),
      applicationId: endpoint.applicationId,
      organizationId: endpoint.organizationId,
      data: { webhookId: endpoint.id },
    };
    const delivery = this.dataSource.manager.create(WebhookDeliveryEntity, {
      endpointId: endpoint.id,
      applicationId: endpoint.applicationId,
      eventId,
      eventType: WEBHOOK_PING_EVENT,
      status: 'pending',
      attempts: 0,
      nextAttemptAt: now,
      lastAttemptAt: null,
      lastStatusCode: null,
      lastError: null,
      deliveredAt: null,
    });
    delivery.payload = { ...body };
    return toDelivery(await this.dataSource.manager.save(delivery));
  }

  private assertUrl(url: string): void {
    const problem = webhookUrlProblem(url, {
      allowPrivateTargets: this.config.WEBHOOK_ALLOW_PRIVATE_TARGETS,
      allowInsecureHttp: this.config.WEBHOOK_ALLOW_INSECURE_HTTP,
    });
    if (problem) {
      throw ApiError.validation([{ path: 'url', message: problem }]);
    }
  }

  private async requireEndpoint(
    manager: EntityManager,
    actor: Actor,
    webhookId: string,
  ): Promise<WebhookEndpointEntity> {
    const endpoint = await manager.findOneBy(WebhookEndpointEntity, { id: webhookId });
    if (!endpoint) {
      throw ApiError.notFound('Webhook');
    }
    await this.access.requireApplication(
      actor.principal,
      endpoint.applicationId,
      'applications.manage',
      manager,
      'Webhook',
    );
    return endpoint;
  }
}
