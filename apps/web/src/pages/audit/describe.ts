import type { AuditEntry } from '@shipmap/contracts';
import { z } from 'zod';
import { formatBps } from '../../components/status';
import { formatDay } from '../../components/ui';

/** Names the dashboard already knows, used to turn IDs into words. */
export interface AuditNames {
  currentUserId: string;
  member: (userId: string) => { name: string; email: string } | undefined;
  channel: (id: string) => { name: string; slug: string; applicationId: string } | undefined;
  application: (id: string) => string | undefined;
  apiKey: (id: string) => string | undefined;
  incomingWebhook: (id: string) => string | undefined;
}

export interface AuditField {
  label: string;
  value: string;
  mono?: boolean;
}

export const short = (id: string) => `${id.slice(0, 8)}…`;

/** Areas of the action filter: each is one resource type. */
export const AREAS: { resourceType: string; label: string }[] = [
  { resourceType: 'organization', label: 'Organization' },
  { resourceType: 'membership', label: 'Members' },
  { resourceType: 'application', label: 'Application' },
  { resourceType: 'channel', label: 'Channels' },
  { resourceType: 'channel_head', label: 'Signed channel heads' },
  { resourceType: 'installation', label: 'Installations' },
  { resourceType: 'release', label: 'Releases' },
  { resourceType: 'channel_release', label: 'Releases in channels' },
  { resourceType: 'artifact', label: 'Artifacts' },
  { resourceType: 'rollout', label: 'Rollouts' },
  { resourceType: 'api_key', label: 'API keys' },
  { resourceType: 'signing_key', label: 'Signing keys' },
  { resourceType: 'webhook', label: 'Webhooks' },
  { resourceType: 'incoming_webhook', label: 'Incoming webhooks' },
];

/** Every action the API records, by the resource type it is recorded on. */
export const ACTIONS: Record<string, { action: string; label: string }[]> = {
  organization: [
    { action: 'organization.created', label: 'Created' },
    { action: 'organization.updated', label: 'Renamed' },
    { action: 'system.bootstrapped', label: 'First owner bootstrapped' },
  ],
  membership: [
    { action: 'member.added', label: 'Added' },
    { action: 'member.role_changed', label: 'Role changed' },
    { action: 'member.removed', label: 'Removed or left' },
    { action: 'member.activation_reissued', label: 'New activation token' },
  ],
  application: [
    { action: 'application.created', label: 'Created' },
    { action: 'application.updated', label: 'Changed' },
    { action: 'storage.orphans_deleted', label: 'Storage cleaned up' },
  ],
  channel: [
    { action: 'channel.created', label: 'Created' },
    { action: 'channel.updated', label: 'Changed' },
    { action: 'channel_head.sequence_reset', label: 'Head sequence reset' },
  ],
  channel_head: [{ action: 'channel_head.published', label: 'Signed head published' }],
  installation: [
    { action: 'installation.channel_assigned', label: 'Moved to a channel' },
    { action: 'installation.deleted', label: 'Deleted' },
  ],
  release: [
    { action: 'release.created', label: 'Created' },
    { action: 'release.notes_updated', label: 'Notes edited' },
    { action: 'release.published', label: 'Published' },
    { action: 'release.revoked', label: 'Revoked' },
  ],
  channel_release: [
    { action: 'release.promoted', label: 'Made available in a channel' },
    { action: 'release.withdrawn', label: 'Withdrawn from a channel' },
  ],
  artifact: [
    { action: 'artifact.upload_prepared', label: 'Upload prepared' },
    { action: 'artifact.verification_requested', label: 'Verification requested' },
    { action: 'artifact.finalized', label: 'Finalized' },
    { action: 'artifact.rejected', label: 'Rejected' },
    { action: 'artifact.deleted', label: 'Deleted' },
  ],
  rollout: [
    { action: 'rollout.started', label: 'Started' },
    { action: 'rollout.scheduled', label: 'Scheduled' },
    { action: 'rollout.advanced', label: 'Advanced by hand' },
    { action: 'rollout.stage_advanced', label: 'Stage advanced' },
    { action: 'rollout.held', label: 'Held' },
    { action: 'rollout.paused', label: 'Paused' },
    { action: 'rollout.resumed', label: 'Resumed' },
    { action: 'rollout.cancelled', label: 'Cancelled' },
    { action: 'rollout.completed', label: 'Completed' },
  ],
  api_key: [
    { action: 'api_key.created', label: 'Created' },
    { action: 'api_key.revoked', label: 'Revoked' },
  ],
  signing_key: [
    { action: 'signing_key.registered', label: 'Registered' },
    { action: 'signing_key.revoked', label: 'Revoked' },
  ],
  webhook: [
    { action: 'webhook.created', label: 'Added' },
    { action: 'webhook.updated', label: 'Changed' },
    { action: 'webhook.deleted', label: 'Deleted' },
    { action: 'webhook.secret_rotated', label: 'Secret rotated' },
  ],
  incoming_webhook: [
    { action: 'incoming_webhook.created', label: 'Added' },
    { action: 'incoming_webhook.updated', label: 'Changed' },
    { action: 'incoming_webhook.deleted', label: 'Deleted' },
    { action: 'incoming_webhook.token_rotated', label: 'URL replaced' },
  ],
};

const KNOWN = new Set(Object.values(ACTIONS).flatMap((list) => list.map((item) => item.action)));

/** Scheduler reason codes (packages/domain policy) in words. */
const REASONS: Record<string, string> = {
  insufficient_data: 'not enough finished update attempts yet',
  stale_data: 'no recent update reports',
  failure_threshold_exceeded: 'failure rate above the health gate',
  coverage_not_met: 'too many updates still pending',
};

const Details = z.record(z.string(), z.unknown());
const record = (value: unknown): Record<string, unknown> => {
  const parsed = Details.safeParse(value);
  return parsed.success ? parsed.data : {};
};
const text = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : typeof value === 'number' ? String(value) : undefined;
const num = (value: unknown): number | null => (typeof value === 'number' ? value : null);

const LABELS: Record<string, string> = {
  fromBps: 'Share before',
  toBps: 'Share after',
  percentageBps: 'Share',
  fromStage: 'Stage before',
  toStage: 'Stage after',
  maxFailureRateBps: 'Failure gate',
  failureRateBps: 'Failure rate',
};

const humanize = (key: string): string => {
  const known = LABELS[key];
  if (known) return known;
  const words = key
    .replace(/Bps$/, '')
    .replace(/Id$/, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

const bytes = (value: number): string => {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
};

/** One recorded value in words; IDs become names where the dashboard knows them. */
function formatValue(key: string, value: unknown, names: AuditNames): AuditField['value'] {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (Array.isArray(value)) return value.map(String).join(', ') || '—';
  if (typeof value === 'number') {
    if (key.endsWith('Bps')) return formatBps(value);
    if (/bytes|size/i.test(key)) return bytes(value);
    if (key === 'fromStage' || key === 'toStage') return String(value + 1);
    return value.toLocaleString('en-US');
  }
  if (typeof value === 'string') {
    if (/channelId$/i.test(key)) {
      const channel = names.channel(value);
      return channel ? `${channel.name} (${channel.slug})` : short(value);
    }
    if (key === 'userId' || key === 'ownerUserId') return names.member(value)?.name ?? short(value);
    if (key === 'applicationId') return names.application(value) ?? short(value);
    if (/Id$/.test(key) && /^[0-9a-f-]{36}$/.test(value)) return short(value);
    if (/At$/.test(key)) return formatDay(value);
    if (key === 'reason') return REASONS[value] ?? value;
    return value;
  }
  return JSON.stringify(value);
}

const isMonoKey = (key: string) => /Id$|sha256|keyId|digest|target/i.test(key);

/** Recorded details as label/value rows: before → after first, then the rest. */
export function detailFields(entry: AuditEntry, names: AuditNames): AuditField[] {
  const details = entry.details;
  const fields: AuditField[] = [];
  const before = record(details.before);
  const after = record(details.after);
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const from = formatValue(key, before[key], names);
    const to = formatValue(key, after[key], names);
    if (from !== to) fields.push({ label: humanize(key), value: `${from} → ${to}` });
  }
  for (const [key, value] of Object.entries(details)) {
    if (key === 'before' || key === 'after' || key === 'applicationId') continue;
    const formatted = formatValue(key, value, names);
    // Names stay in the UI font; raw IDs, digests and targets are monospaced.
    fields.push({
      label: humanize(key),
      value: formatted,
      mono: isMonoKey(key) && (!/Id$/.test(key) || formatted.endsWith('…') || key === 'keyId'),
    });
  }
  return fields;
}

/** The application an entry belongs to, when its details say. */
export function applicationOf(entry: AuditEntry, names: AuditNames): string | null {
  const details = entry.details;
  const direct = text(details.applicationId);
  if (direct) return names.application(direct) ?? short(direct);
  if (entry.resourceType === 'application' && entry.resourceId) {
    return names.application(entry.resourceId) ?? short(entry.resourceId);
  }
  const channelId =
    (entry.resourceType === 'channel' ? entry.resourceId : null) ??
    text(details.channelId) ??
    text(record(details.after).channelId) ??
    text(details.defaultChannelId);
  const channel = channelId ? names.channel(channelId) : undefined;
  return channel ? (names.application(channel.applicationId) ?? null) : null;
}

/** Who did it, in words. */
export function actorOf(
  entry: AuditEntry,
  names: AuditNames,
): { kind: 'you' | 'user' | 'api_key' | 'incoming_webhook' | 'system'; name: string; sub: string } {
  const id = entry.actorId;
  switch (entry.actorType) {
    case 'user': {
      const member = id ? names.member(id) : undefined;
      if (!member)
        return { kind: 'user', name: 'Former member', sub: `user ${id ? short(id) : ''}` };
      return id === names.currentUserId
        ? { kind: 'you', name: member.name, sub: 'you' }
        : { kind: 'user', name: member.name, sub: member.email };
    }
    case 'api_key': {
      const name = id ? names.apiKey(id) : undefined;
      return name
        ? { kind: 'api_key', name, sub: 'CI API key' }
        : { kind: 'api_key', name: 'CI API key', sub: `api_key ${id ? short(id) : ''}` };
    }
    case 'incoming_webhook': {
      const name = id ? names.incomingWebhook(id) : undefined;
      return {
        kind: 'incoming_webhook',
        name: name ?? 'Incoming webhook',
        sub: name ? 'incoming webhook' : `incoming_webhook ${id ? short(id) : ''}`,
      };
    }
    case 'system':
      return {
        kind: 'system',
        name: 'Shipmap',
        sub: entry.action.startsWith('rollout.')
          ? 'rollout scheduler'
          : entry.action.startsWith('storage.')
            ? 'storage clean-up'
            : 'first-run bootstrap',
      };
  }
}

/** The entry as a sentence; `known` is false for actions without one. */
export function describe(
  entry: AuditEntry,
  names: AuditNames,
): { sentence: string; known: boolean } {
  const d = entry.details;
  const before = record(d.before);
  const after = record(d.after);
  const member = (id: unknown) => {
    const value = text(id);
    return value ? (names.member(value)?.name ?? `a former member (${short(value)})`) : 'a member';
  };
  const channel = (id: unknown) => {
    const value = text(id);
    const found = value ? names.channel(value) : undefined;
    return found ? found.slug : value ? `channel ${short(value)}` : 'a channel';
  };
  const pct = (value: unknown) => (num(value) === null ? '?' : formatBps(num(value)));
  const reason = (value: unknown) => {
    const raw = text(value);
    return raw ? `: ${REASONS[raw] ?? raw}` : '';
  };
  const changed = Object.keys(after)
    .filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]))
    .map((key) => humanize(key).toLowerCase());
  const changes = changed.length ? `: ${changed.join(', ')}` : '';
  const resource = entry.resourceId ? short(entry.resourceId) : '';
  const name = text(d.name) ?? '';
  const sentences: Record<string, () => string> = {
    'organization.created': () => `Created organization ${name}`,
    'organization.updated': () =>
      `Renamed the organization from ${text(before.name) ?? '?'} to ${text(after.name) ?? '?'}`,
    'system.bootstrapped': () => `Created organization ${text(d.slug) ?? ''} with its first owner`,
    'member.added': () =>
      `Added ${member(d.userId)} as ${text(d.role) ?? '?'}${d.accountCreated === true ? ', with a new pending account' : ''}`,
    'member.role_changed': () =>
      `Changed ${member(d.userId)}'s role from ${text(before.role) ?? '?'} to ${text(after.role) ?? '?'}`,
    'member.removed': () =>
      entry.actorId && entry.actorId === text(d.userId)
        ? `Left the organization (was ${text(d.role) ?? '?'})`
        : `Removed ${member(d.userId)} (was ${text(d.role) ?? '?'})`,
    'member.activation_reissued': () => `Issued a new activation token for ${member(d.userId)}`,
    'application.created': () => `Created application ${name}`,
    'application.updated': () => `Changed the application${changes}`,
    'storage.orphans_deleted': () =>
      `Deleted ${num(d.objects) ?? '?'} unreferenced stored objects (${bytes(num(d.bytes) ?? 0)})`,
    'channel.created': () =>
      `Created ${text(d.visibility) ?? ''} channel ${name}`.replace('  ', ' '),
    'channel.updated': () =>
      `Changed channel ${text(before.name) ?? text(after.name) ?? ''}${changes}`,
    'installation.channel_assigned': () =>
      `Moved installation ${resource} from ${channel(before.channelId)} to ${channel(after.channelId)}`,
    'installation.deleted': () => `Deleted installation ${resource}`,
    'release.created': () => `Created release ${text(d.version) ?? ''}`,
    'release.notes_updated': () => 'Edited release notes',
    'release.published': () =>
      `Published release ${text(d.version) ?? ''} with ${num(d.artifactCount) ?? '?'} artifacts, signed by ${text(d.keyId)?.slice(0, 8) ?? '?'}…`,
    'release.revoked': () => `Revoked release ${text(d.version) ?? ''}${reason(d.reason)}`,
    'release.promoted': () =>
      `Made release ${text(d.version) ?? ''} available in ${channel(d.channelId)}`,
    'release.withdrawn': () =>
      `Withdrew a release from ${channel(d.channelId)}${d.cancelledRolloutId ? ' and cancelled its rollout' : ''}`,
    'artifact.upload_prepared': () => `Prepared the upload of a ${text(d.target) ?? ''} artifact`,
    'artifact.finalized': () =>
      `Finalized a ${text(d.target) ?? ''} artifact (${bytes(num(d.size) ?? 0)})`,
    'artifact.deleted': () => `Deleted a ${text(d.target) ?? ''} artifact`,
    'artifact.verification_requested': () =>
      `Requested verification of a ${text(d.target) ?? ''} artifact`,
    'artifact.rejected': () =>
      `Rejected a ${text(d.target) ?? ''} artifact: ${text(d.reason) ?? 'unknown reason'}`,
    'rollout.started': () =>
      text(d.version)
        ? `Started a rollout of ${text(d.version) ?? ''} in ${channel(d.channelId)} at ${pct(d.percentageBps)}${d.automatic === true ? ', automatic' : ''}`
        : `Started a scheduled rollout in ${channel(d.channelId)} at ${pct(d.toBps)}`,
    'rollout.scheduled': () =>
      `Scheduled a rollout of ${text(d.version) ?? ''} in ${channel(d.channelId)} for ${text(d.startsAt) ? formatDay(text(d.startsAt) ?? '') : '?'}`,
    'rollout.advanced': () =>
      `Advanced a rollout from ${pct(before.percentageBps)} to ${pct(after.percentageBps)}${reason(d.reason)}`,
    'rollout.stage_advanced': () =>
      `Advanced a rollout in ${channel(d.channelId)} (${pct(d.fromBps)} → ${pct(d.toBps)})`,
    'rollout.held': () =>
      `Held a rollout in ${channel(d.channelId)} at ${pct(d.toBps)}${reason(d.reason)}`,
    'rollout.paused': () =>
      entry.actorType === 'system'
        ? `Paused a rollout in ${channel(d.channelId)} at ${pct(d.toBps)}${reason(d.reason)}`
        : `Paused a rollout at ${pct(after.percentageBps ?? before.percentageBps)}${reason(d.reason)}`,
    'rollout.resumed': () => `Resumed a rollout at ${pct(after.percentageBps)}`,
    'rollout.cancelled': () =>
      `Cancelled a rollout at ${pct(before.percentageBps)}${reason(d.reason)}`,
    'rollout.completed': () => `Completed a rollout in ${channel(d.channelId)}`,
    'api_key.created': () => `Created API key ${name}`,
    'api_key.revoked': () => `Revoked API key ${name}`,
    'signing_key.registered': () =>
      `Registered ${text(d.purpose) === 'freshness' ? 'freshness' : 'signing'} key ${name} (${text(d.keyId)?.slice(0, 8) ?? '?'}…)`,
    'channel_head.published': () => {
      const count = num(d.releaseCount);
      return `Published signed head #${num(d.sequence) ?? '?'} of ${text(d.channel) ?? channel(d.channelId)}, listing ${count ?? '?'} release${count === 1 ? '' : 's'}, valid until ${text(d.expiresAt) ? formatDay(text(d.expiresAt) ?? '') : '?'}`;
    },
    'channel_head.sequence_reset': () =>
      `Reset the signed head sequence of ${text(d.channel) ?? '?'} (was #${num(d.previousSequence) ?? '?'}, removed ${num(d.removedHeads) ?? '?'} head${num(d.removedHeads) === 1 ? '' : 's'})`,
    'signing_key.revoked': () => `Revoked signing key ${text(d.keyId)?.slice(0, 8) ?? '?'}…`,
    'webhook.created': () => `Added a webhook to ${text(d.host) ?? '?'}`,
    'webhook.updated': () => `Changed the webhook to ${text(after.host) ?? '?'}${changes}`,
    'webhook.deleted': () => `Deleted the webhook to ${text(d.host) ?? '?'}`,
    'webhook.secret_rotated': () => "Rotated a webhook's signing secret",
    'incoming_webhook.created': () => `Added incoming webhook ${name}`,
    'incoming_webhook.updated': () => `Changed incoming webhook ${name}`,
    'incoming_webhook.deleted': () => `Deleted incoming webhook ${name}`,
    'incoming_webhook.token_rotated': () => `Replaced the URL of incoming webhook ${name}`,
  };
  const sentence = sentences[entry.action];
  return sentence && KNOWN.has(entry.action)
    ? { sentence: sentence(), known: true }
    : { sentence: entry.action, known: false };
}
