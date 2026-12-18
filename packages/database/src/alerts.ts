import {
  API_KEY_EXPIRED_NOTICE_SECONDS,
  API_KEY_EXPIRY_WARNING_SECONDS,
  HEAD_EXPIRED_NOTICE_SECONDS,
  HEAD_EXPIRY_WARNING_SECONDS,
  WEBHOOK_FAILURE_ALERT_INTERVAL_SECONDS,
  alertForEvent,
  apiKeyExpiryDue,
  apiKeyExpiryEmail,
  headExpiryDue,
  headExpiryEmail,
  isAlertEnabled,
  isRole,
  releaseAlertEmail,
  rolloutAlertEmail,
  webhookFailingEmail,
  type AlertActor,
  type AlertKind,
  type AlertScope,
  type ApiKeyExpiryStage,
  type HeadExpiryStage,
  type RenderedEmail,
} from '@shipmap/domain';
import { In, type DataSource, type EntityManager } from 'typeorm';
import { ApiKeyEntity } from './entities/api-key.entity';
import { ApplicationEntity } from './entities/application.entity';
import { ChannelHeadEntity } from './entities/channel-head.entity';
import { ChannelEntity } from './entities/channel.entity';
import { IncomingWebhookEntity } from './entities/incoming-webhook.entity';
import { OrganizationEntity } from './entities/organization.entity';
import { ReleaseEntity } from './entities/release.entity';
import { RolloutEntity } from './entities/rollout.entity';
import { UserEntity } from './entities/user.entity';
import { enqueueEmail } from './mail';
import { recordHeadExpiring, type WebhookEventBody } from './webhooks';

/**
 * Email alerts (ADR 0012 §4): the worker turns outbox events and a few
 * conditions Shipmap owns into email for members who asked for them. With
 * email off (`mail` null) the same work runs and marks everything handled,
 * so nothing is sent later about the past.
 */

export interface AlertMail {
  publicUrl: string;
}

export interface AlertRecipient {
  userId: string;
  email: string;
}

/**
 * Members of the application's organization who get `kind`: active users
 * whose role allows it and whose choice (or role default) is on. Checked
 * when each alert is queued, so a lost role or a removal stops alerts.
 */
export async function alertRecipients(
  manager: EntityManager,
  applicationId: string,
  kind: AlertKind,
  excludeUserId: string | null = null,
): Promise<AlertRecipient[]> {
  const rows = await manager.query<
    { user_id: string; email: string; role: string; enabled: boolean | null }[]
  >(
    `SELECT u.id AS user_id, u.email_normalized AS email, m.role, p.enabled
       FROM applications a
       JOIN memberships m ON m.organization_id = a.organization_id
       JOIN users u ON u.id = m.user_id AND u.status = 'active'
       LEFT JOIN notification_preferences p
         ON p.user_id = m.user_id AND p.application_id = a.id AND p.alert = $2
      WHERE a.id = $1
      ORDER BY u.email_normalized`,
    [applicationId, kind],
  );
  return rows
    .filter(
      (row) =>
        row.user_id !== excludeUserId &&
        isRole(row.role) &&
        isAlertEnabled(row.role, kind, row.enabled),
    )
    .map((row) => ({ userId: row.user_id, email: row.email }));
}

async function scopeOf(
  manager: EntityManager,
  applicationId: string,
  publicUrl: string,
): Promise<AlertScope> {
  const application = await manager.findOneByOrFail(ApplicationEntity, { id: applicationId });
  const organization = await manager.findOneByOrFail(OrganizationEntity, {
    id: application.organizationId,
  });
  return {
    publicUrl,
    organization: { slug: organization.slug, name: organization.name },
    application: { slug: application.slug, name: application.name },
  };
}

async function queueFor(
  manager: EntityManager,
  recipients: AlertRecipient[],
  email: RenderedEmail,
  now: Date,
): Promise<number> {
  for (const recipient of recipients) {
    await enqueueEmail(
      manager,
      {
        kind: email.kind,
        userId: recipient.userId,
        recipient: recipient.email,
        subject: email.subject,
        text: email.text,
        html: email.html,
      },
      now,
    );
  }
  return recipients.length;
}

async function actorOf(
  manager: EntityManager,
  type: string | null,
  id: string | null,
): Promise<AlertActor> {
  if (id) {
    if (type === 'user') {
      const user = await manager.findOneBy(UserEntity, { id });
      if (user) return { kind: 'user', name: user.displayName || user.emailNormalized };
    } else if (type === 'api_key') {
      const key = await manager.findOneBy(ApiKeyEntity, { id });
      if (key) return { kind: 'api_key', name: key.name };
    } else if (type === 'incoming_webhook') {
      const hook = await manager.findOneBy(IncomingWebhookEntity, { id });
      if (hook) return { kind: 'incoming_webhook', name: hook.name };
    }
  }
  return { kind: 'scheduler' };
}

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {};
const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);

function stageOf(rollout: RolloutEntity): { index: number; count: number } | null {
  const policy = rollout.policy;
  if (
    rollout.currentStage === null ||
    policy === null ||
    typeof policy !== 'object' ||
    !('stages' in policy) ||
    !Array.isArray(policy.stages)
  ) {
    return null;
  }
  return { index: rollout.currentStage, count: policy.stages.length };
}

const ROLLOUT_EVENTS = {
  'rollout.paused': 'paused',
  'rollout.completed': 'completed',
  'rollout.cancelled': 'cancelled',
  'rollout.started': 'started',
  'rollout.scheduled': 'scheduled',
} as const;
const RELEASE_EVENTS = {
  'release.revoked': 'revoked',
  'release.withdrawn': 'withdrawn',
  'release.published': 'published',
} as const;

function isKeyOf<T extends object>(map: T, key: string): key is Extract<keyof T, string> {
  return Object.prototype.hasOwnProperty.call(map, key);
}

interface OutboxRow {
  id: string;
  event_type: string;
  payload: WebhookEventBody;
  actor_type: string | null;
  actor_id: string | null;
}

async function renderEvent(
  manager: EntityManager,
  event: OutboxRow,
  scope: AlertScope,
): Promise<RenderedEmail | null> {
  const data = record(event.payload.data);
  const occurredAt = new Date(event.payload.occurredAt);
  const actor = await actorOf(manager, event.actor_type, event.actor_id);
  const release = record(data.release);

  if (isKeyOf(ROLLOUT_EVENTS, event.event_type)) {
    const rolloutId = text(record(data.rollout).id);
    const rollout = rolloutId ? await manager.findOneBy(RolloutEntity, { id: rolloutId }) : null;
    if (!rollout) return null;
    const channel = await manager.findOneByOrFail(ChannelEntity, { id: rollout.channelId });
    const decision = record(data.decision);
    return rolloutAlertEmail({
      ...scope,
      event: ROLLOUT_EVENTS[event.event_type],
      channel: { slug: channel.slug, name: channel.name },
      version: text(release.version) ?? '',
      occurredAt,
      percentageBps: rollout.percentageBps,
      stage: stageOf(rollout),
      actor,
      reason: text(decision.reason),
      details: record(decision.details),
      startedAt: rollout.startsAt ?? rollout.createdAt,
      scheduledFor: rollout.startsAt,
    });
  }

  if (event.event_type === 'channel_head.expiring') {
    const headId = text(record(data.head).id);
    const head = headId ? await manager.findOneBy(ChannelHeadEntity, { id: headId }) : null;
    if (!head) return null;
    const [channel, application] = await Promise.all([
      manager.findOneByOrFail(ChannelEntity, { id: head.channelId }),
      manager.findOneByOrFail(ApplicationEntity, { id: head.applicationId }),
    ]);
    return headExpiryEmail({
      ...scope,
      channel: { slug: channel.slug, name: channel.name },
      sequence: head.sequence,
      expiresAt: head.expiresAt,
      expired: data.expired === true,
      freshnessMode: application.freshnessMode,
      now: occurredAt,
    });
  }

  if (isKeyOf(RELEASE_EVENTS, event.event_type)) {
    const releaseId = text(release.id);
    const entity = releaseId ? await manager.findOneBy(ReleaseEntity, { id: releaseId }) : null;
    if (!entity) return null;
    const kind = RELEASE_EVENTS[event.event_type];
    const channelSlug = text(record(data.channel).slug);
    const stopped =
      kind === 'published'
        ? []
        : await manager.query<{ slug: string; percentage_bps: number }[]>(
            `SELECT c.slug, r.percentage_bps
               FROM rollouts r JOIN channels c ON c.id = r.channel_id
              WHERE r.release_id = $1 AND r.ended_at = $2 AND r.status IN ('revoked', 'cancelled')
                AND ($3::text IS NULL OR c.slug = $3::text)
              ORDER BY c.slug`,
            [entity.id, occurredAt, kind === 'withdrawn' ? channelSlug : null],
          );
    return releaseAlertEmail({
      ...scope,
      event: kind,
      releaseId: entity.id,
      version: entity.version,
      occurredAt,
      actor,
      reason: text(data.reason),
      channel: channelSlug ? { slug: channelSlug } : null,
      stoppedRollouts: stopped.map((row) => ({
        channel: row.slug,
        percentageBps: row.percentage_bps,
      })),
    });
  }
  return null;
}

export interface AlertRun {
  events: number;
  emails: number;
}

/**
 * Turns outbox events into alert emails, in the same transaction that marks
 * the events handled. Safe with concurrent workers (SKIP LOCKED). The member
 * who caused an event is not emailed about it.
 */
export async function fanOutAlerts(
  dataSource: DataSource,
  now: Date,
  mail: AlertMail | null,
  limit = 100,
): Promise<AlertRun> {
  return dataSource.transaction(async (manager) => {
    const events = await manager.query<OutboxRow[]>(
      `SELECT id, event_type, payload, actor_type, actor_id FROM outbox
        WHERE alerts_processed_at IS NULL
        ORDER BY created_at LIMIT $1 FOR UPDATE SKIP LOCKED`,
      [limit],
    );
    let emails = 0;
    for (const event of events) {
      if (!mail) break;
      const decisionReason = text(record(record(event.payload.data).decision).reason);
      const kind = alertForEvent(event.event_type, decisionReason);
      const applicationId = event.payload.applicationId;
      if (!kind || !applicationId) continue;
      const exclude = event.actor_type === 'user' ? event.actor_id : null;
      const recipients = await alertRecipients(manager, applicationId, kind, exclude);
      if (recipients.length === 0) continue;
      const scope = await scopeOf(manager, applicationId, mail.publicUrl);
      const email = await renderEvent(manager, event, scope);
      if (email) emails += await queueFor(manager, recipients, email, now);
    }
    if (events.length > 0) {
      await manager.query(`UPDATE outbox SET alerts_processed_at = $1 WHERE id = ANY($2)`, [
        now,
        events.map((event) => event.id),
      ]);
    }
    return { events: events.length, emails };
  });
}

/**
 * Warns about API keys 7 days before they expire and on the day they do,
 * once each; the stage sent is stored on the key so restarts don't repeat it.
 */
export async function alertExpiringApiKeys(
  dataSource: DataSource,
  now: Date,
  mail: AlertMail | null,
  limit = 100,
): Promise<AlertRun> {
  return dataSource.transaction(async (manager) => {
    const candidates = await manager.query<{ id: string }[]>(
      `SELECT id FROM api_keys
        WHERE revoked_at IS NULL AND expiry_alert_stage < 2
          AND expires_at <= $1::timestamptz + make_interval(secs => $2)
          AND expires_at > $1::timestamptz - make_interval(secs => $3)
        ORDER BY expires_at LIMIT $4
        FOR UPDATE SKIP LOCKED`,
      [now, API_KEY_EXPIRY_WARNING_SECONDS, API_KEY_EXPIRED_NOTICE_SECONDS, limit],
    );
    const keys =
      candidates.length > 0
        ? await manager.findBy(ApiKeyEntity, { id: In(candidates.map((row) => row.id)) })
        : [];
    let emails = 0;
    let handled = 0;
    for (const key of keys) {
      const due = apiKeyExpiryDue(key.expiresAt, expiryStage(key.expiryAlertStage), now);
      if (!due) continue;
      handled += 1;
      await manager.update(ApiKeyEntity, { id: key.id }, { expiryAlertStage: due });
      if (!mail) continue;
      const recipients = await alertRecipients(manager, key.applicationId, 'api_key.expiring');
      if (recipients.length === 0) continue;
      const scope = await scopeOf(manager, key.applicationId, mail.publicUrl);
      emails += await queueFor(
        manager,
        recipients,
        apiKeyExpiryEmail({
          ...scope,
          name: key.name,
          scopes: key.scopes,
          expiresAt: key.expiresAt,
          lastUsedAt: key.lastUsedAt,
          expired: due === 2,
          now,
        }),
        now,
      );
    }
    return { events: handled, emails };
  });
}

/**
 * Records `channel_head.expiring` (ADR 0021) when a channel's current head
 * has three days of validity left and again when it expires, once each; the
 * stage is stored on the head row. The event goes out as a webhook (the
 * publisher's CI can refresh) and as an alert through {@link fanOutAlerts}.
 * Superseded heads are never reported.
 */
export async function recordExpiringHeads(
  dataSource: DataSource,
  now: Date,
  limit = 100,
): Promise<number> {
  return dataSource.transaction(async (manager) => {
    const candidates = await manager.query<{ id: string }[]>(
      `SELECT h.id FROM channel_heads h
        WHERE h.expiry_alert_stage < 2
          AND h.expires_at <= $1::timestamptz + make_interval(secs => $2)
          AND h.expires_at > $1::timestamptz - make_interval(secs => $3)
          AND h.sequence = (SELECT max(c.sequence) FROM channel_heads c WHERE c.channel_id = h.channel_id)
        ORDER BY h.expires_at LIMIT $4
        FOR UPDATE OF h SKIP LOCKED`,
      [now, HEAD_EXPIRY_WARNING_SECONDS, HEAD_EXPIRED_NOTICE_SECONDS, limit],
    );
    const heads =
      candidates.length > 0
        ? await manager.findBy(ChannelHeadEntity, { id: In(candidates.map((row) => row.id)) })
        : [];
    let recorded = 0;
    for (const head of heads) {
      const due = headExpiryDue(head.expiresAt, headStage(head.expiryAlertStage), now);
      if (!due) continue;
      await manager.update(ChannelHeadEntity, { id: head.id }, { expiryAlertStage: due });
      await recordHeadExpiring(manager, head, due === 2, now);
      recorded += 1;
    }
    return recorded;
  });
}

function headStage(value: number): HeadExpiryStage {
  return value >= 2 ? 2 : value === 1 ? 1 : 0;
}

function expiryStage(value: number): ApiKeyExpiryStage {
  return value >= 2 ? 2 : value === 1 ? 1 : 0;
}

/**
 * One alert per endpoint when deliveries to it have given up, at most once
 * per 24 hours. Disabled endpoints are skipped: their deliveries fail on
 * purpose.
 */
export async function alertFailingWebhooks(
  dataSource: DataSource,
  now: Date,
  mail: AlertMail | null,
  limit = 50,
): Promise<AlertRun> {
  return dataSource.transaction(async (manager) => {
    const rows = await manager.query<
      {
        endpoint_id: string;
        application_id: string;
        url: string;
        description: string | null;
        event_type: string;
        last_status_code: number | null;
        last_error: string | null;
        last_attempt_at: Date;
      }[]
    >(
      `WITH due AS (
         SELECT e.id FROM webhook_endpoints e
          WHERE e.enabled
            AND (e.failure_alerted_at IS NULL
                 OR e.failure_alerted_at <= $1::timestamptz - make_interval(secs => $2))
            AND EXISTS (
              SELECT 1 FROM webhook_deliveries d
               WHERE d.endpoint_id = e.id AND d.status = 'failed'
                 AND d.last_attempt_at > COALESCE(e.failure_alerted_at, e.created_at))
          ORDER BY e.id LIMIT $3
          FOR UPDATE SKIP LOCKED
       )
       SELECT e.id AS endpoint_id, e.application_id, e.url, e.description,
              d.event_type, d.last_status_code, d.last_error, d.last_attempt_at
         FROM due
         JOIN webhook_endpoints e ON e.id = due.id
         CROSS JOIN LATERAL (
           SELECT event_type, last_status_code, last_error, last_attempt_at
             FROM webhook_deliveries
            WHERE endpoint_id = e.id AND status = 'failed'
            ORDER BY last_attempt_at DESC LIMIT 1
         ) d`,
      [now, WEBHOOK_FAILURE_ALERT_INTERVAL_SECONDS, limit],
    );
    let emails = 0;
    for (const row of rows) {
      await manager.query(`UPDATE webhook_endpoints SET failure_alerted_at = $2 WHERE id = $1`, [
        row.endpoint_id,
        now,
      ]);
      if (!mail) continue;
      const recipients = await alertRecipients(manager, row.application_id, 'webhook.failing');
      if (recipients.length === 0) continue;
      const scope = await scopeOf(manager, row.application_id, mail.publicUrl);
      emails += await queueFor(
        manager,
        recipients,
        webhookFailingEmail({
          ...scope,
          endpointName: row.description,
          origin: originOf(row.url),
          eventType: row.event_type,
          lastAnswer:
            row.last_status_code !== null
              ? `HTTP ${row.last_status_code}`
              : (row.last_error ?? 'no answer'),
          failedAt: row.last_attempt_at,
        }),
        now,
      );
    }
    return { events: rows.length, emails };
  });
}

/** Scheme and host only: paths and queries of webhook URLs often hold tokens. */
function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return 'an invalid address';
  }
}
