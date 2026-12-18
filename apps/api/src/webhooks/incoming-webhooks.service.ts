import { Inject, Injectable } from '@nestjs/common';
import type {
  CreateIncomingWebhookRequest,
  IncomingWebhook,
  IncomingWebhookCallResponse,
  IncomingWebhookTokenResponse,
  UpdateIncomingWebhookRequest,
} from '@shipmap/contracts';
import { ChannelEntity, IncomingWebhookEntity } from '@shipmap/database';
import { INCOMING_WEBHOOK_TOKEN_PREFIX, verifyBodySignature } from '@shipmap/domain';
import type { DataSource, EntityManager } from 'typeorm';
import { AccessService } from '../access/access.service';
import { AuditService } from '../audit/audit.service';
import type { Actor } from '../auth/current.decorator';
import { RATE_LIMITER, type RateLimiter } from '../auth/rate-limiter';
import { ApiError } from '../common/api-error';
import { generateSecret, sha256Hex } from '../common/secrets';
import { CLOCK, DATA_SOURCE, type Clock } from '../providers';
import { RolloutsService } from '../rollouts/rollouts.service';

export const INCOMING_CALLS_PER_MINUTE = 60;
const TOKEN_PATTERN = /^whin_[A-Za-z0-9_-]{43}$/;

function toIncoming(entity: IncomingWebhookEntity): IncomingWebhook {
  return {
    id: entity.id,
    applicationId: entity.applicationId,
    channelId: entity.channelId,
    name: entity.name,
    eventType: entity.eventType,
    enabled: entity.enabled,
    signatureHeader: entity.signatureHeader,
    lastCalledAt: entity.lastCalledAt?.toISOString() ?? null,
    lastResult: entity.lastResult,
    createdAt: entity.createdAt.toISOString(),
    updatedAt: entity.updatedAt.toISOString(),
  };
}

const newToken = (): string => `${INCOMING_WEBHOOK_TOKEN_PREFIX}${generateSecret()}`;
const tokenResponse = (
  entity: IncomingWebhookEntity,
  token: string,
): IncomingWebhookTokenResponse => ({
  webhook: toIncoming(entity),
  token,
  path: `/v1/hooks/in/${token}`,
});

/**
 * Incoming webhooks (ADR 0011): typed events an outside tool reports to a URL.
 * `crash_spike` pauses one channel's running rollout. Only a hash of the URL
 * token is stored; the body is never parsed or stored, only hashed when a
 * signature header is configured.
 */
@Injectable()
export class IncomingWebhooksService {
  constructor(
    @Inject(DATA_SOURCE) private readonly dataSource: DataSource,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(RATE_LIMITER) private readonly rateLimiter: RateLimiter,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly rollouts: RolloutsService,
  ) {}

  async list(actor: Actor, applicationId: string): Promise<IncomingWebhook[]> {
    await this.access.requireApplication(actor.principal, applicationId, 'applications.manage');
    const rows = await this.dataSource.manager.find(IncomingWebhookEntity, {
      where: { applicationId },
      order: { createdAt: 'ASC', id: 'ASC' },
    });
    return rows.map(toIncoming);
  }

  async create(
    actor: Actor,
    applicationId: string,
    input: CreateIncomingWebhookRequest,
  ): Promise<IncomingWebhookTokenResponse> {
    return this.dataSource.transaction(async (manager) => {
      const { application } = await this.access.requireApplication(
        actor.principal,
        applicationId,
        'applications.manage',
        manager,
      );
      await this.requireChannelOf(manager, applicationId, input.channelId);
      const token = newToken();
      const saved = await manager.save(
        manager.create(IncomingWebhookEntity, {
          organizationId: application.organizationId,
          applicationId,
          channelId: input.channelId,
          name: input.name,
          eventType: input.eventType,
          tokenHash: sha256Hex(token),
          signatureHeader: input.signature?.header ?? null,
          signingSecret: input.signature?.secret ?? null,
          enabled: true,
          createdByUserId: actor.principal.userId,
          lastCalledAt: null,
          lastResult: null,
        }),
      );
      await this.record(manager, actor, saved, 'incoming_webhook.created', {
        eventType: saved.eventType,
        channelId: saved.channelId,
        signatureHeader: saved.signatureHeader,
      });
      return tokenResponse(saved, token);
    });
  }

  async update(
    actor: Actor,
    webhookId: string,
    input: UpdateIncomingWebhookRequest,
  ): Promise<IncomingWebhook> {
    return this.dataSource.transaction(async (manager) => {
      const webhook = await this.requireWebhook(manager, actor, webhookId);
      if (input.channelId !== undefined) {
        await this.requireChannelOf(manager, webhook.applicationId, input.channelId);
        webhook.channelId = input.channelId;
      }
      if (input.name !== undefined) webhook.name = input.name;
      if (input.enabled !== undefined) webhook.enabled = input.enabled;
      if (input.signature !== undefined) {
        webhook.signatureHeader = input.signature?.header ?? null;
        webhook.signingSecret = input.signature?.secret ?? null;
      }
      const saved = await manager.save(webhook);
      await this.record(manager, actor, saved, 'incoming_webhook.updated', {
        channelId: saved.channelId,
        enabled: saved.enabled,
        signatureHeader: saved.signatureHeader,
      });
      return toIncoming(saved);
    });
  }

  async remove(actor: Actor, webhookId: string): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const webhook = await this.requireWebhook(manager, actor, webhookId);
      await manager.delete(IncomingWebhookEntity, { id: webhook.id });
      await this.record(manager, actor, webhook, 'incoming_webhook.deleted', {});
    });
  }

  async rotateToken(actor: Actor, webhookId: string): Promise<IncomingWebhookTokenResponse> {
    return this.dataSource.transaction(async (manager) => {
      const webhook = await this.requireWebhook(manager, actor, webhookId);
      const token = newToken();
      webhook.tokenHash = sha256Hex(token);
      const saved = await manager.save(webhook);
      await this.record(manager, actor, saved, 'incoming_webhook.token_rotated', {});
      return tokenResponse(saved, token);
    });
  }

  /**
   * Handles a call to `/v1/hooks/in/:token`. Unknown, malformed and disabled
   * tokens look the same (404). The body is only used to check a signature.
   */
  async call(
    token: string,
    body: Buffer,
    header: (name: string) => string | undefined,
    requestId: string | null,
  ): Promise<IncomingWebhookCallResponse> {
    if (!TOKEN_PATTERN.test(token)) {
      throw ApiError.notFound('Incoming webhook');
    }
    const tokenHash = sha256Hex(token);
    const allowed = await this.rateLimiter.consume(
      `incoming-webhook:${tokenHash}`,
      INCOMING_CALLS_PER_MINUTE,
      60,
    );
    if (!allowed) {
      throw ApiError.rateLimited();
    }
    const webhook = await this.dataSource.manager.findOneBy(IncomingWebhookEntity, { tokenHash });
    if (!webhook || !webhook.enabled) {
      throw ApiError.notFound('Incoming webhook');
    }
    const now = this.clock.now();
    const signed = webhook.signatureHeader !== null && webhook.signingSecret !== null;
    if (
      signed &&
      !verifyBodySignature(webhook.signingSecret ?? '', body, header(webhook.signatureHeader ?? ''))
    ) {
      await this.dataSource.manager.update(
        IncomingWebhookEntity,
        { id: webhook.id },
        { lastCalledAt: now, lastResult: 'rejected_signature' },
      );
      throw ApiError.unauthorized(
        'invalid_signature',
        'The webhook signature is missing or invalid',
      );
    }
    // Every event type has one fixed action; crash_spike pauses the rollout.
    const result = await this.rollouts.pauseForIncomingWebhook(
      webhook,
      `Crash spike reported via incoming webhook "${webhook.name}"`,
      requestId,
    );
    await this.dataSource.manager.update(
      IncomingWebhookEntity,
      { id: webhook.id },
      { lastCalledAt: now, lastResult: result },
    );
    return { eventType: webhook.eventType, result };
  }

  private async requireChannelOf(
    manager: EntityManager,
    applicationId: string,
    channelId: string,
  ): Promise<void> {
    const channel = await manager.findOneBy(ChannelEntity, { id: channelId, applicationId });
    if (!channel) {
      throw ApiError.validation([
        { path: 'channelId', message: 'must be a channel of this application' },
      ]);
    }
  }

  private async requireWebhook(
    manager: EntityManager,
    actor: Actor,
    webhookId: string,
  ): Promise<IncomingWebhookEntity> {
    const webhook = await manager.findOneBy(IncomingWebhookEntity, { id: webhookId });
    if (!webhook) {
      throw ApiError.notFound('Incoming webhook');
    }
    await this.access.requireApplication(
      actor.principal,
      webhook.applicationId,
      'applications.manage',
      manager,
      'Incoming webhook',
    );
    return webhook;
  }

  private async record(
    manager: EntityManager,
    actor: Actor,
    webhook: IncomingWebhookEntity,
    action: string,
    details: Record<string, unknown>,
  ): Promise<void> {
    await this.audit.record(manager, {
      organizationId: webhook.organizationId,
      applicationId: webhook.applicationId,
      actor: { type: 'user', id: actor.principal.userId },
      action,
      resourceType: 'incoming_webhook',
      resourceId: webhook.id,
      requestId: actor.requestId,
      details: { applicationId: webhook.applicationId, name: webhook.name, ...details },
    });
  }
}
