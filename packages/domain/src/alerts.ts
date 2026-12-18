import { hasPermission, type Permission, type Role } from './authorization';

/**
 * Email alerts (ADR 0012 §4): a fan-out of events Shipmap already records to
 * members who asked for them, per application and alert.
 */
export const ALERT_KINDS = [
  'rollout.paused',
  'rollout.completed',
  'rollout.stopped',
  'rollout.started',
  'release.revoked',
  'release.published',
  'api_key.expiring',
  'webhook.failing',
  'channel_head.expiring',
] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];

export function isAlertKind(value: string): value is AlertKind {
  return (ALERT_KINDS as readonly string[]).includes(value);
}

/** What a member needs to receive an alert; checked again when it is queued. */
export const ALERT_PERMISSION: Readonly<Record<AlertKind, Permission>> = {
  'rollout.paused': 'releases.read',
  'rollout.completed': 'releases.read',
  'rollout.stopped': 'releases.read',
  'rollout.started': 'releases.read',
  'release.revoked': 'releases.read',
  'release.published': 'releases.read',
  'api_key.expiring': 'credentials.manage',
  'webhook.failing': 'credentials.manage',
  'channel_head.expiring': 'releases.read',
};

/** Alerts that start on for owners and admins; everything else starts off. */
const ON_FOR_MANAGERS: ReadonlySet<AlertKind> = new Set([
  'rollout.paused',
  'api_key.expiring',
  'webhook.failing',
  'channel_head.expiring',
]);

export function isAlertAvailable(role: Role, kind: AlertKind): boolean {
  return hasPermission(role, ALERT_PERMISSION[kind]);
}

/** The role default, used while the member has not chosen. */
export function alertDefault(role: Role, kind: AlertKind): boolean {
  return (role === 'owner' || role === 'admin') && ON_FOR_MANAGERS.has(kind);
}

/** Whether a member gets an alert: allowed for the role, then their choice or the default. */
export function isAlertEnabled(role: Role, kind: AlertKind, chosen: boolean | null): boolean {
  return isAlertAvailable(role, kind) && (chosen ?? alertDefault(role, kind));
}

/**
 * The alert an outbox event produces, if any. A rollout revoked with its
 * release, or cancelled because its release was withdrawn from the channel,
 * is reported by the release alert instead of a second email.
 */
export function alertForEvent(eventType: string, decisionReason: string | null): AlertKind | null {
  switch (eventType) {
    case 'rollout.paused':
      return 'rollout.paused';
    case 'rollout.completed':
      return 'rollout.completed';
    case 'rollout.cancelled':
      return decisionReason === WITHDRAWN_REASON ? null : 'rollout.stopped';
    case 'rollout.started':
    case 'rollout.scheduled':
      return 'rollout.started';
    case 'release.revoked':
    case 'release.withdrawn':
      return 'release.revoked';
    case 'release.published':
      return 'release.published';
    case 'channel_head.expiring':
      return 'channel_head.expiring';
    default:
      return null;
  }
}

/** The decision reason recorded when a withdrawal cancels a rollout. */
export const WITHDRAWN_REASON = 'withdrawn from channel';

/** API keys are warned this long before they expire, then on the day. */
export const API_KEY_EXPIRY_WARNING_SECONDS = 7 * 86_400;
/** An expired key is reported only this soon after expiring, never for old keys. */
export const API_KEY_EXPIRED_NOTICE_SECONDS = 86_400;

/** 0: nothing sent yet, 1: the 7-day warning, 2: the expired notice. */
export type ApiKeyExpiryStage = 0 | 1 | 2;

/** The expiry alert a key is due for now, or null. */
export function apiKeyExpiryDue(expiresAt: Date, sent: ApiKeyExpiryStage, now: Date): 1 | 2 | null {
  const left = expiresAt.getTime() - now.getTime();
  if (left <= 0) {
    return sent < 2 && -left < API_KEY_EXPIRED_NOTICE_SECONDS * 1000 ? 2 : null;
  }
  return sent < 1 && left <= API_KEY_EXPIRY_WARNING_SECONDS * 1000 ? 1 : null;
}

/** At most one failing-webhook alert per endpoint in this window. */
export const WEBHOOK_FAILURE_ALERT_INTERVAL_SECONDS = 86_400;

/** A member may send themselves one test email per this many seconds. */
export const TEST_EMAIL_INTERVAL_SECONDS = 60;
