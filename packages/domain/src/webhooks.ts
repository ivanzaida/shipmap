import { createHmac, timingSafeEqual } from 'node:crypto';
import { BlockList, isIP } from 'node:net';

/**
 * Outbound webhook rules (ADR 0011): which events exist, how deliveries are
 * retried, how they are signed and which network targets are refused.
 */
export const WEBHOOK_EVENT_TYPES = [
  'release.published',
  'release.revoked',
  'release.withdrawn',
  'rollout.started',
  'rollout.scheduled',
  'rollout.advanced',
  'rollout.paused',
  'rollout.resumed',
  'rollout.completed',
  'rollout.cancelled',
  'rollout.revoked',
  'channel_head.refresh_needed',
  'channel_head.expiring',
] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

/** Test deliveries sent from the dashboard; not subscribable. */
export const WEBHOOK_PING_EVENT = 'webhook.ping';

export type RolloutDecisionName =
  | 'started'
  | 'stage_advanced'
  | 'completed'
  | 'held'
  | 'paused'
  | 'resumed'
  | 'manual_advance'
  | 'cancelled'
  | 'revoked'
  | 'edited';

/**
 * The event a rollout decision produces. `held` repeats every few minutes
 * and produces none; neither does a plan edit (`edited`, ADR 0020), which
 * changes nothing about who is offered the release. A start into the
 * `scheduled` state is its own event.
 */
export function eventTypeForDecision(
  decision: RolloutDecisionName,
  statusAfter: string,
): WebhookEventType | null {
  switch (decision) {
    case 'started':
      return statusAfter === 'scheduled' ? 'rollout.scheduled' : 'rollout.started';
    case 'stage_advanced':
    case 'manual_advance':
      return 'rollout.advanced';
    case 'completed':
      return 'rollout.completed';
    case 'paused':
      return 'rollout.paused';
    case 'resumed':
      return 'rollout.resumed';
    case 'cancelled':
      return 'rollout.cancelled';
    case 'revoked':
      return 'rollout.revoked';
    case 'held':
    case 'edited':
      return null;
  }
}

/** Delays before retries 1..8; the first attempt is immediate. About 22 hours in total. */
export const WEBHOOK_RETRY_DELAYS_SECONDS = [30, 120, 600, 1800, 3600, 7200, 21600, 43200] as const;
/** The first attempt plus one retry per delay. */
export const WEBHOOK_MAX_ATTEMPTS = WEBHOOK_RETRY_DELAYS_SECONDS.length + 1;

/**
 * When to try again after `attemptsMade` failed attempts, or `null` when the
 * delivery has used all its attempts.
 */
export function nextWebhookAttemptAt(attemptsMade: number, failedAt: Date): Date | null {
  if (!Number.isInteger(attemptsMade) || attemptsMade < 1) {
    throw new RangeError('attemptsMade must be a positive integer');
  }
  const delay = WEBHOOK_RETRY_DELAYS_SECONDS[attemptsMade - 1];
  if (attemptsMade >= WEBHOOK_MAX_ATTEMPTS || delay === undefined) {
    return null;
  }
  return new Date(failedAt.getTime() + delay * 1000);
}

/** `Shipmap-Signature` header value: `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`. */
export function signWebhookPayload(secret: string, timestampSeconds: number, body: string): string {
  const mac = createHmac('sha256', secret).update(`${timestampSeconds}.${body}`).digest('hex');
  return `t=${timestampSeconds},v1=${mac}`;
}

/**
 * Receiver-side check, also used in tests: the signature matches and the
 * timestamp is within `toleranceSeconds` of `now`.
 */
export function verifyWebhookSignature(
  secret: string,
  header: string,
  body: string,
  now: Date,
  toleranceSeconds = 300,
): boolean {
  const parts = new Map(
    header.split(',').map((part) => {
      const index = part.indexOf('=');
      return [part.slice(0, index).trim(), part.slice(index + 1).trim()] as const;
    }),
  );
  const timestamp = Number(parts.get('t'));
  const given = parts.get('v1');
  if (!Number.isInteger(timestamp) || !given || !/^[0-9a-f]{64}$/.test(given)) {
    return false;
  }
  if (Math.abs(now.getTime() / 1000 - timestamp) > toleranceSeconds) {
    return false;
  }
  const expected = signWebhookPayload(secret, timestamp, body).split('v1=')[1] ?? '';
  return timingSafeEqual(Buffer.from(given, 'hex'), Buffer.from(expected, 'hex'));
}

const BLOCKED = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  BLOCKED.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  BLOCKED.addSubnet(network, prefix, 'ipv6');
}

/**
 * Whether an IP address is loopback, private, link-local, CGNAT, unique-local,
 * multicast or otherwise not a public internet target. IPv4-mapped IPv6
 * addresses are judged by their IPv4 part. Non-IP input counts as blocked.
 */
export function isBlockedWebhookAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  const ip = mapped?.[1] ?? address;
  const family = isIP(ip);
  if (family === 0) {
    return true;
  }
  return BLOCKED.check(ip, family === 4 ? 'ipv4' : 'ipv6');
}

/** Prefix of incoming webhook URL tokens (`/v1/hooks/in/whin_…`). */
export const INCOMING_WEBHOOK_TOKEN_PREFIX = 'whin_';

/**
 * Provider-neutral body signature for incoming webhooks: hex HMAC-SHA256 of
 * the raw request body with a shared secret (the scheme Sentry, among
 * others, uses).
 */
export function bodySignature(secret: string, body: Uint8Array): string {
  return createHmac('sha256', secret).update(body).digest('hex');
}

/** Constant-time check of a hex body signature header against the raw body. */
export function verifyBodySignature(
  secret: string,
  body: Uint8Array,
  header: string | undefined,
): boolean {
  if (!header || !/^[0-9a-f]{64}$/i.test(header.trim())) {
    return false;
  }
  const expected = Buffer.from(bodySignature(secret, body), 'hex');
  return timingSafeEqual(Buffer.from(header.trim().toLowerCase(), 'hex'), expected);
}
