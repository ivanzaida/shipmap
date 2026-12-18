import { randomUUID } from 'node:crypto';
import {
  WEBHOOK_EVENT_TYPES,
  eventTypeForDecision,
  nextWebhookAttemptAt,
  signWebhookPayload,
  type WebhookEventType,
} from '@shipmap/domain';
import type { DataSource, EntityManager } from 'typeorm';
import { ApplicationEntity } from './entities/application.entity';
import { ChannelEntity } from './entities/channel.entity';
import { OutboxEntity } from './entities/outbox.entity';
import { ReleaseEntity } from './entities/release.entity';
import type { RolloutDecisionEntity } from './entities/rollout-decision.entity';
import type { RolloutEntity } from './entities/rollout.entity';

/**
 * Outbound webhooks (ADR 0011). State changes write outbox rows in their own
 * transaction; the worker fans them out to endpoints and delivers them.
 */

export interface WebhookEventBody {
  id: string;
  type: string;
  occurredAt: string;
  applicationId: string;
  organizationId: string;
  data: Record<string, unknown>;
}

async function organizationOf(manager: EntityManager, applicationId: string): Promise<string> {
  const application = await manager.findOneOrFail(ApplicationEntity, {
    where: { id: applicationId },
    select: { id: true, organizationId: true },
  });
  return application.organizationId;
}

/** Who caused an event, kept on the outbox row for alerts and out of webhook payloads. */
export interface EventActor {
  type: 'user' | 'api_key' | 'scheduler' | 'incoming_webhook';
  id: string | null;
}

async function enqueue(
  manager: EntityManager,
  type: WebhookEventType,
  applicationId: string,
  occurredAt: Date,
  data: Record<string, unknown>,
  actor: EventActor,
): Promise<void> {
  const id = randomUUID();
  const body: WebhookEventBody = {
    id,
    type,
    occurredAt: occurredAt.toISOString(),
    applicationId,
    organizationId: await organizationOf(manager, applicationId),
    data,
  };
  const row = manager.create(OutboxEntity, {
    id,
    eventType: type,
    processedAt: null,
    actorType: actor.type,
    actorId: actor.id,
    alertsProcessedAt: null,
  });
  row.payload = { ...body };
  await manager.save(row);
}

const releaseRef = (release: ReleaseEntity) => ({
  id: release.id,
  version: release.version,
  status: release.status,
});

/** Records the event for a rollout decision, if it has one (`held` has none). */
export async function recordRolloutEvent(
  manager: EntityManager,
  rollout: RolloutEntity,
  decision: RolloutDecisionEntity,
): Promise<void> {
  const type = eventTypeForDecision(decision.decision, rollout.status);
  if (!type) {
    return;
  }
  const [channel, release] = await Promise.all([
    manager.findOneByOrFail(ChannelEntity, { id: rollout.channelId }),
    manager.findOneByOrFail(ReleaseEntity, { id: rollout.releaseId }),
  ]);
  await enqueue(
    manager,
    type,
    rollout.applicationId,
    decision.decidedAt,
    {
      rollout: {
        id: rollout.id,
        status: rollout.status,
        percentageBps: rollout.percentageBps,
        kind: rollout.policy ? 'staged' : 'fixed',
        currentStage: rollout.currentStage,
      },
      channel: { id: channel.id, slug: channel.slug },
      release: releaseRef(release),
      decision: {
        kind: decision.decision,
        by: decision.actorType === 'scheduler' ? 'scheduler' : decision.actorType,
        reason: decision.reason,
        fromBps: decision.fromBps,
        toBps: decision.toBps,
        details: decision.details,
      },
    },
    { type: decision.actorType, id: decision.actorId },
  );
}

/** Records `release.published`, `release.revoked` or `release.withdrawn`. */
export async function recordReleaseEvent(
  manager: EntityManager,
  type: 'release.published' | 'release.revoked' | 'release.withdrawn',
  release: ReleaseEntity,
  occurredAt: Date,
  actor: EventActor,
  extra: { channel?: ChannelEntity; reason?: string | null } = {},
): Promise<void> {
  await enqueue(
    manager,
    type,
    release.applicationId,
    occurredAt,
    {
      release: releaseRef(release),
      ...(extra.channel ? { channel: { id: extra.channel.id, slug: extra.channel.slug } } : {}),
      ...(extra.reason !== undefined ? { reason: extra.reason } : {}),
    },
    actor,
  );
}

/**
 * Records `channel_head.refresh_needed` (ADR 0021) after a promotion,
 * withdrawal or revocation changed what a channel's signed head may list, so
 * the publisher's CI can run `shipmap head refresh`. Only for channels that
 * already have a head or whose application uses heads (mode not `off`).
 */
export async function recordHeadRefreshNeeded(
  manager: EntityManager,
  channel: ChannelEntity,
  reason: 'promoted' | 'withdrawn' | 'revoked',
  release: ReleaseEntity,
  occurredAt: Date,
  actor: EventActor,
): Promise<void> {
  const rows = await manager.query<
    { freshness_mode: string; sequence: string | null; expires_at: Date | null }[]
  >(
    `SELECT a.freshness_mode, h.sequence, h.expires_at
       FROM applications a
       LEFT JOIN LATERAL (
         SELECT sequence, expires_at FROM channel_heads
          WHERE channel_id = $1 ORDER BY sequence DESC LIMIT 1
       ) h ON true
      WHERE a.id = $2`,
    [channel.id, channel.applicationId],
  );
  const row = rows[0];
  if (!row || (row.freshness_mode === 'off' && row.sequence === null)) {
    return;
  }
  await enqueue(
    manager,
    'channel_head.refresh_needed',
    channel.applicationId,
    occurredAt,
    {
      channel: { id: channel.id, slug: channel.slug },
      reason,
      release: releaseRef(release),
      head:
        row.sequence !== null && row.expires_at !== null
          ? { sequence: Number(row.sequence), expiresAt: row.expires_at.toISOString() }
          : null,
    },
    actor,
  );
}

/** Records `channel_head.expiring` for the worker's expiry check (ADR 0021). */
export async function recordHeadExpiring(
  manager: EntityManager,
  head: { id: string; applicationId: string; channelId: string; sequence: number; expiresAt: Date },
  expired: boolean,
  occurredAt: Date,
): Promise<void> {
  const channel = await manager.findOneByOrFail(ChannelEntity, { id: head.channelId });
  await enqueue(
    manager,
    'channel_head.expiring',
    head.applicationId,
    occurredAt,
    {
      channel: { id: channel.id, slug: channel.slug },
      head: { id: head.id, sequence: head.sequence, expiresAt: head.expiresAt.toISOString() },
      expired,
    },
    { type: 'scheduler', id: null },
  );
}

/**
 * Turns unprocessed webhook events into one pending delivery per enabled,
 * subscribed endpoint. Idempotent per (endpoint, event); safe with concurrent
 * workers (SKIP LOCKED).
 */
export async function fanOutWebhookEvents(
  dataSource: DataSource,
  now: Date,
  limit = 200,
): Promise<{ events: number; deliveries: number }> {
  return dataSource.transaction(async (manager) => {
    const events = await manager.query<
      { id: string; event_type: string; payload: WebhookEventBody }[]
    >(
      `SELECT id, event_type, payload FROM outbox
        WHERE processed_at IS NULL AND event_type = ANY($1)
        ORDER BY created_at LIMIT $2 FOR UPDATE SKIP LOCKED`,
      [WEBHOOK_EVENT_TYPES as readonly string[], limit],
    );
    let deliveries = 0;
    for (const event of events) {
      const inserted = await manager.query<{ id: string }[]>(
        `INSERT INTO webhook_deliveries
           (endpoint_id, application_id, event_id, event_type, payload, status, next_attempt_at)
         SELECT e.id, e.application_id, $1::uuid, $2::text, $3::jsonb, 'pending', $4::timestamptz
           FROM webhook_endpoints e
          WHERE e.application_id = $5::uuid AND e.enabled AND $2::text = ANY(e.event_types)
         ON CONFLICT ON CONSTRAINT "UQ_webhook_deliveries_endpoint_event" DO NOTHING
         RETURNING id`,
        [
          event.id,
          event.event_type,
          JSON.stringify(event.payload),
          now,
          event.payload.applicationId,
        ],
      );
      deliveries += inserted.length;
    }
    if (events.length > 0) {
      await manager.query(`UPDATE outbox SET processed_at = $1 WHERE id = ANY($2)`, [
        now,
        events.map((event) => event.id),
      ]);
    }
    return { events: events.length, deliveries };
  });
}

export interface WebhookRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/** Sends one request: a status code, or an error that never contains secrets. */
export type WebhookSender = (
  request: WebhookRequest,
) => Promise<{ status: number } | { error: string }>;

export interface DeliveryRun {
  attempted: number;
  delivered: number;
  retrying: number;
  failed: number;
}

const LEASE_SECONDS = 300;

/**
 * Delivers due deliveries. Each is claimed with a lease (its next attempt
 * moves 5 minutes ahead) before the HTTP call, so no transaction is held
 * while sending and a crashed worker's claims are retried after the lease.
 */
export async function deliverDueWebhooks(
  dataSource: DataSource,
  now: Date,
  send: WebhookSender,
  limit = 20,
): Promise<DeliveryRun> {
  const claimed = await dataSource.query<
    {
      id: string;
      event_type: string;
      payload: WebhookEventBody;
      attempts: number;
      url: string;
      secret: string;
      enabled: boolean;
    }[]
  >(
    `WITH due AS (
       SELECT id FROM webhook_deliveries
        WHERE status = 'pending' AND next_attempt_at <= $1
        ORDER BY next_attempt_at LIMIT $2 FOR UPDATE SKIP LOCKED
     ), claimed AS (
       UPDATE webhook_deliveries d
          SET attempts = d.attempts + 1, last_attempt_at = $1,
              next_attempt_at = $1::timestamptz + make_interval(secs => $3)
         FROM due WHERE d.id = due.id
       RETURNING d.id, d.endpoint_id, d.event_type, d.payload, d.attempts
     )
     SELECT c.id, c.event_type, c.payload, c.attempts, e.url, e.secret, e.enabled
       FROM claimed c JOIN webhook_endpoints e ON e.id = c.endpoint_id`,
    [now, limit, LEASE_SECONDS],
  );
  const run: DeliveryRun = { attempted: 0, delivered: 0, retrying: 0, failed: 0 };
  await Promise.all(
    claimed.map(async (delivery) => {
      if (!delivery.enabled) {
        await finish(dataSource, delivery.id, 'failed', null, 'endpoint disabled', now);
        run.failed += 1;
        return;
      }
      run.attempted += 1;
      const body = JSON.stringify(delivery.payload);
      const timestamp = Math.floor(now.getTime() / 1000);
      const result = await send({
        url: delivery.url,
        body,
        headers: {
          'content-type': 'application/json',
          'user-agent': 'Shipmap-Webhooks/1',
          'shipmap-event': delivery.event_type,
          'shipmap-delivery': delivery.id,
          'shipmap-signature': signWebhookPayload(delivery.secret, timestamp, body),
        },
      });
      const status = 'status' in result ? result.status : null;
      if (status !== null && status >= 200 && status < 300) {
        await finish(dataSource, delivery.id, 'delivered', status, null, now);
        run.delivered += 1;
        return;
      }
      const error = 'error' in result ? result.error : `HTTP ${status ?? 'error'}`;
      const next = nextWebhookAttemptAt(delivery.attempts, now);
      if (next) {
        await dataSource.query(
          `UPDATE webhook_deliveries SET next_attempt_at = $2::timestamptz, last_status_code = $3::integer, last_error = $4::text
            WHERE id = $1 AND status = 'pending'`,
          [delivery.id, next, status, error.slice(0, 200)],
        );
        run.retrying += 1;
      } else {
        await finish(dataSource, delivery.id, 'failed', status, error, now);
        run.failed += 1;
      }
    }),
  );
  return run;
}

async function finish(
  dataSource: DataSource,
  id: string,
  status: 'delivered' | 'failed',
  statusCode: number | null,
  error: string | null,
  now: Date,
): Promise<void> {
  await dataSource.query(
    `UPDATE webhook_deliveries
        SET status = $2::text, next_attempt_at = NULL, last_status_code = $3::integer, last_error = $4::text,
            delivered_at = CASE WHEN $2::text = 'delivered' THEN $5::timestamptz ELSE NULL END
      WHERE id = $1 AND status = 'pending'`,
    [id, status, statusCode, error?.slice(0, 200) ?? null, now],
  );
}

/** Deletes finished deliveries and processed outbox rows past their retention. */
export async function purgeWebhookHistory(
  dataSource: DataSource,
  now: Date,
  deliveryRetentionDays = 30,
  outboxRetentionDays = 7,
): Promise<{ deliveries: number; outbox: number }> {
  const day = 86_400_000;
  // A top-level DELETE … RETURNING comes back from TypeORM as [rows, count],
  // so its length was always 2; count in a SELECT instead.
  const count = async (sql: string, before: Date): Promise<number> => {
    const rows = await dataSource.query<{ removed: number }[]>(
      `WITH removed AS (${sql} RETURNING 1) SELECT count(*)::int AS removed FROM removed`,
      [before],
    );
    return rows[0]?.removed ?? 0;
  };
  const deliveries = await count(
    `DELETE FROM webhook_deliveries WHERE status <> 'pending' AND created_at < $1`,
    new Date(now.getTime() - deliveryRetentionDays * day),
  );
  const outbox = await count(
    `DELETE FROM outbox
      WHERE processed_at IS NOT NULL AND processed_at < $1
        AND alerts_processed_at IS NOT NULL AND alerts_processed_at < $1`,
    new Date(now.getTime() - outboxRetentionDays * day),
  );
  return { deliveries, outbox };
}
