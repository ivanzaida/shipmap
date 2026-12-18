import { formatUtc, renderEmail, singleLine, type RenderedEmail } from './email-templates';

/**
 * Alert email content (ADR 0012 §4). Same rules as account emails: plain text
 * with minimal HTML, links only to PUBLIC_URL, names escaped, and never crash
 * data, installation details, secrets or webhook URL paths.
 */

export interface AlertScope {
  publicUrl: string;
  organization: { slug: string; name: string };
  application: { slug: string; name: string };
}

/** Who caused an event; the scheduler is Shipmap itself (a health gate). */
export type AlertActor =
  { kind: 'scheduler' } | { kind: 'user' | 'api_key' | 'incoming_webhook'; name: string };

const PAUSE_LABEL = 'Rollout paused';

/** Dashboard address of an application page: `/<org>/<app>/<path>`. */
export function applicationUrl(scope: AlertScope, path: string): string {
  return `${scope.publicUrl}/${encodeURIComponent(scope.organization.slug)}/${encodeURIComponent(scope.application.slug)}/${path}`;
}

/** "20%", "6.2%", "0.05%". */
export function formatPercent(bps: number): string {
  const percent = bps / 100;
  return `${Number.isInteger(percent) ? percent : Number(percent.toFixed(percent < 1 ? 2 : 1))}%`;
}

/** "3 days, 10 minutes", "2 hours", "less than a minute". */
export function formatDuration(milliseconds: number): string {
  const minutes = Math.floor(milliseconds / 60_000);
  const parts: [number, string][] = [
    [Math.floor(minutes / 1440), 'day'],
    [Math.floor((minutes % 1440) / 60), 'hour'],
    [minutes % 60, 'minute'],
  ];
  const shown = parts
    .filter(([value]) => value > 0)
    .slice(0, 2)
    .map(([value, unit]) => `${value} ${unit}${value === 1 ? '' : 's'}`);
  return shown.length > 0 ? shown.join(', ') : 'less than a minute';
}

function names(scope: AlertScope) {
  return {
    org: singleLine(scope.organization.name, 200),
    app: singleLine(scope.application.name, 200),
  };
}

function footer(scope: AlertScope, label: string) {
  const { org, app } = names(scope);
  return {
    why: `You get this because “${label}” is on for ${app} in your Shipmap notifications (${org}).`,
    manage: `Turn it off: ${applicationUrl(scope, 'settings/notifications')}`,
  };
}

function actorName(actor: AlertActor): string {
  return actor.kind === 'scheduler' ? 'Shipmap' : singleLine(actor.name, 200);
}

function actorLabel(actor: AlertActor): string {
  switch (actor.kind) {
    case 'scheduler':
      return 'Shipmap (scheduler)';
    case 'user':
      return singleLine(actor.name, 200);
    case 'api_key':
      return `API key “${singleLine(actor.name, 200)}”`;
    case 'incoming_webhook':
      return `Incoming webhook “${singleLine(actor.name, 200)}”`;
  }
}

const numberOf = (details: Record<string, unknown>, key: string): number | null => {
  const value = details[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
};

export interface RolloutAlertInput extends AlertScope {
  event: 'paused' | 'completed' | 'cancelled' | 'started' | 'scheduled';
  channel: { slug: string; name: string };
  version: string;
  occurredAt: Date;
  percentageBps: number;
  /** Zero-based stage of a staged rollout and the number of stages. */
  stage: { index: number; count: number } | null;
  actor: AlertActor;
  reason: string | null;
  details: Record<string, unknown>;
  startedAt: Date | null;
  scheduledFor: Date | null;
}

export function rolloutAlertEmail(input: RolloutAlertInput): RenderedEmail {
  const { app } = names(input);
  const channel = singleLine(input.channel.slug, 100);
  const version = singleLine(input.version, 100);
  const at = formatUtc(input.occurredAt);
  const reached =
    formatPercent(input.percentageBps) +
    (input.stage ? ` · stage ${input.stage.index + 1} of ${input.stage.count}` : '');
  const base: [string, string][] = [
    ['Channel', channel],
    ['Release', version],
  ];
  const action = {
    label: 'Open the rollout',
    url: applicationUrl(input, `channels/${encodeURIComponent(input.channel.slug)}`),
  };
  const subjectStart = `[${app}] Rollout of ${version} on ${channel}`;

  if (input.event === 'paused') {
    const failureRate = numberOf(input.details, 'failureRateBps');
    const allowed = numberOf(input.details, 'maxFailureRateBps');
    const failed = numberOf(input.details, 'failedAttempts');
    const finished = numberOf(input.details, 'terminalAttempts');
    const gate =
      input.actor.kind === 'scheduler' &&
      input.reason === 'failure_threshold_exceeded' &&
      failureRate !== null;
    const note =
      'Shipmap never resumes a paused rollout by itself. Look at the failed attempts on the channel page, then resume, or revoke the release.';
    if (gate) {
      return renderEmail({
        kind: 'alert',
        publicUrl: input.publicUrl,
        subject: `${subjectStart} paused: ${formatPercent(failureRate)} of updates failed`,
        heading: 'Rollout paused by a health gate',
        paragraphs: [
          `Shipmap paused the rollout of ${app} ${version} on the ${channel} channel on ${at}. Installations that already have ${version} keep it; nobody new is offered it until a member resumes the rollout.`,
        ],
        facts: [
          ...base,
          ['Reached', reached],
          [
            'Failed updates',
            formatPercent(failureRate) +
              (failed !== null && finished !== null
                ? ` · ${failed} of ${finished} finished attempts`
                : ''),
          ],
          ...(allowed !== null
            ? [['Gate allows', `up to ${formatPercent(allowed)}`] as [string, string]]
            : []),
        ],
        action,
        note,
        ...footer(input, PAUSE_LABEL),
      });
    }
    const crashTool = input.actor.kind === 'incoming_webhook';
    return renderEmail({
      kind: 'alert',
      publicUrl: input.publicUrl,
      subject: `${subjectStart} paused by ${actorName(input.actor)}`,
      heading: crashTool ? 'Rollout paused by a crash tool' : 'Rollout paused',
      paragraphs: [
        crashTool
          ? `The incoming webhook “${actorName(input.actor)}” asked Shipmap to pause the rollout of ${app} ${version} on the ${channel} channel on ${at}. Nobody new is offered ${version} until a member resumes the rollout.`
          : `${actorLabel(input.actor)} paused the rollout of ${app} ${version} on the ${channel} channel on ${at}. Nobody new is offered ${version} until a member resumes the rollout.`,
      ],
      facts: [...base, ['Reached', reached], ['Paused by', actorLabel(input.actor)]],
      action,
      note: crashTool
        ? 'Shipmap only knows that the webhook asked for a pause. Why it fired is in your crash tool; Shipmap never receives crash data.'
        : note,
      ...footer(input, PAUSE_LABEL),
    });
  }

  if (input.event === 'completed') {
    return renderEmail({
      kind: 'alert',
      publicUrl: input.publicUrl,
      subject: `[${app}] ${version} reached everyone on ${channel}`,
      heading: 'Rollout completed',
      paragraphs: [
        `The rollout of ${app} ${version} on the ${channel} channel reached 100% on ${at}. Every installation on ${channel} is now offered ${version}.`,
      ],
      facts: [
        ...base,
        ...(input.startedAt
          ? ([
              ['Started', formatUtc(input.startedAt)],
              ['Took', formatDuration(input.occurredAt.getTime() - input.startedAt.getTime())],
            ] as [string, string][])
          : []),
      ],
      action: { ...action, label: 'Open the channel' },
      ...footer(input, 'Rollout completed'),
    });
  }

  if (input.event === 'cancelled') {
    return renderEmail({
      kind: 'alert',
      publicUrl: input.publicUrl,
      subject: `${subjectStart} cancelled`,
      heading: 'Rollout cancelled',
      paragraphs: [
        `${actorLabel(input.actor)} cancelled the rollout of ${app} ${version} on the ${channel} channel on ${at}. Installations that already have ${version} keep it; nobody new is offered it.`,
      ],
      facts: [
        ...base,
        ['Reached', reached],
        ['Cancelled by', actorLabel(input.actor)],
        ...(input.reason ? [['Reason', singleLine(input.reason, 300)] as [string, string]] : []),
      ],
      action,
      ...footer(input, 'Rollout stopped'),
    });
  }

  const scheduled = input.event === 'scheduled' && input.scheduledFor !== null;
  return renderEmail({
    kind: 'alert',
    publicUrl: input.publicUrl,
    subject: `${subjectStart} ${scheduled ? 'scheduled' : 'started'}`,
    heading: scheduled ? 'Rollout scheduled' : 'Rollout started',
    paragraphs: [
      scheduled && input.scheduledFor
        ? `${actorLabel(input.actor)} scheduled a rollout of ${app} ${version} on the ${channel} channel to start on ${formatUtc(input.scheduledFor)}.`
        : `${actorLabel(input.actor)} started a rollout of ${app} ${version} on the ${channel} channel on ${at}.`,
    ],
    facts: [
      ...base,
      ...(scheduled ? [] : ([['Offered to', reached]] as [string, string][])),
      ['Started by', actorLabel(input.actor)],
    ],
    action,
    ...footer(input, 'Rollout started'),
  });
}

export interface ReleaseAlertInput extends AlertScope {
  event: 'revoked' | 'withdrawn' | 'published';
  releaseId: string;
  version: string;
  occurredAt: Date;
  actor: AlertActor;
  reason: string | null;
  /** The channel a release was withdrawn from. */
  channel: { slug: string } | null;
  /** Rollouts the change stopped, with the share they had reached. */
  stoppedRollouts: { channel: string; percentageBps: number }[];
}

export function releaseAlertEmail(input: ReleaseAlertInput): RenderedEmail {
  const { app } = names(input);
  const version = singleLine(input.version, 100);
  const at = formatUtc(input.occurredAt);
  const by = actorLabel(input.actor);
  const action = {
    label: 'Open the release',
    url: applicationUrl(input, `releases/${encodeURIComponent(input.releaseId)}`),
  };
  const stopped: [string, string][] =
    input.stoppedRollouts.length > 0
      ? [
          [
            'Rollouts',
            input.stoppedRollouts
              .map(
                (rollout) =>
                  `${singleLine(rollout.channel, 100)}: ${input.event === 'revoked' ? 'revoked' : 'cancelled'} at ${formatPercent(rollout.percentageBps)}`,
              )
              .join(', '),
          ],
        ]
      : [];

  if (input.event === 'published') {
    return renderEmail({
      kind: 'alert',
      publicUrl: input.publicUrl,
      subject: `[${app}] Release ${version} published`,
      heading: 'Release published',
      paragraphs: [
        `${by} published ${app} ${version} on ${at}. It can now be rolled out to a channel.`,
      ],
      facts: [
        ['Release', version],
        ['Published by', by],
      ],
      action,
      ...footer(input, 'Release published'),
    });
  }

  if (input.event === 'withdrawn') {
    const channel = singleLine(input.channel?.slug ?? 'a channel', 100);
    return renderEmail({
      kind: 'alert',
      publicUrl: input.publicUrl,
      subject: `[${app}] Release ${version} withdrawn from ${channel}`,
      heading: 'Release withdrawn',
      paragraphs: [
        `${by} withdrew ${app} ${version} from the ${channel} channel on ${at}. Installations on ${channel} are no longer offered it; installations that already have it keep it.`,
      ],
      facts: [['Release', version], ['Channel', channel], ['Withdrawn by', by], ...stopped],
      action,
      ...footer(input, 'Release revoked or withdrawn'),
    });
  }

  return renderEmail({
    kind: 'alert',
    publicUrl: input.publicUrl,
    subject: `[${app}] Release ${version} revoked`,
    heading: 'Release revoked',
    paragraphs: [
      `${by} revoked ${app} ${version} on ${at}. Shipmap no longer offers it anywhere` +
        (input.stoppedRollouts.length > 0 ? ', and its rollouts were revoked with it' : '') +
        `. Installations that already have ${version} keep it until a newer release reaches them.`,
    ],
    facts: [
      ['Release', version],
      ['Revoked by', by],
      ...(input.reason ? [['Reason', singleLine(input.reason, 300)] as [string, string]] : []),
      ...stopped,
    ],
    action,
    ...footer(input, 'Release revoked or withdrawn'),
  });
}

export interface ApiKeyExpiryInput extends AlertScope {
  name: string;
  scopes: string[];
  expiresAt: Date;
  lastUsedAt: Date | null;
  expired: boolean;
  now: Date;
}

/** "in 7 days", "tomorrow", "today". */
function expiresIn(expiresAt: Date, now: Date): string {
  const days = Math.ceil((expiresAt.getTime() - now.getTime()) / 86_400_000);
  return days <= 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`;
}

export function apiKeyExpiryEmail(input: ApiKeyExpiryInput): RenderedEmail {
  const { app } = names(input);
  const name = singleLine(input.name, 200);
  return renderEmail({
    kind: 'alert',
    publicUrl: input.publicUrl,
    subject: input.expired
      ? `[${app}] API key “${name}” expired`
      : `[${app}] API key “${name}” expires ${expiresIn(input.expiresAt, input.now)}`,
    heading: input.expired ? 'An API key expired' : 'An API key expires soon',
    paragraphs: [
      input.expired
        ? `The API key “${name}” of ${app} expired on ${formatUtc(input.expiresAt)}. Shipmap now refuses it, so anything that used it has stopped working.`
        : `The API key “${name}” of ${app} expires on ${formatUtc(input.expiresAt)}. After that Shipmap refuses it, so anything that uses it stops working.`,
    ],
    facts: [
      ['Key', name],
      ['Scopes', input.scopes.join(', ')],
      ['Expires', formatUtc(input.expiresAt)],
      ['Last used', input.lastUsedAt ? formatUtc(input.lastUsedAt) : 'never'],
    ],
    action: { label: 'Open API keys', url: applicationUrl(input, 'settings/api-keys') },
    note: input.expired
      ? 'Create a new key, switch your pipeline to it and revoke this one.'
      : 'Create a new key, switch your pipeline to it and revoke this one. Shipmap emails once more on the day it expires.',
    ...footer(input, 'API key expiring'),
  });
}

export interface WebhookFailingInput extends AlertScope {
  /** The endpoint description, or null to show the host. */
  endpointName: string | null;
  /** Scheme and host only: webhook URL paths often embed tokens. */
  origin: string;
  eventType: string;
  lastAnswer: string;
  failedAt: Date;
}

export function webhookFailingEmail(input: WebhookFailingInput): RenderedEmail {
  const { app } = names(input);
  const name = singleLine(input.endpointName ?? input.origin, 200);
  return renderEmail({
    kind: 'alert',
    publicUrl: input.publicUrl,
    subject: `[${app}] Webhook “${name}” gave up on a delivery`,
    heading: 'Webhook deliveries are failing',
    paragraphs: [
      `Shipmap tried to deliver a ${singleLine(input.eventType, 64)} event to the webhook “${name}” of ${app} over about 22 hours and gave up on ${formatUtc(input.failedAt)}.`,
    ],
    facts: [
      ['Webhook', name],
      ['Address', `${input.origin}/… (path hidden)`],
      ['Event', singleLine(input.eventType, 64)],
      ['Last answer', singleLine(input.lastAnswer, 200)],
    ],
    action: { label: 'Open deliveries', url: applicationUrl(input, 'settings/integrations') },
    note: 'Failed deliveries are not resent. You get at most one of these emails a day for each webhook, however many deliveries fail.',
    ...footer(input, 'Webhook deliveries failing'),
  });
}

export function testEmail(input: AlertScope & { email: string; requestedAt: Date }): RenderedEmail {
  const { app } = names(input);
  return renderEmail({
    kind: 'test',
    publicUrl: input.publicUrl,
    subject: 'Shipmap test email',
    heading: 'Email works',
    paragraphs: [
      `You asked for a test email from the Notifications settings of ${app} on ${formatUtc(input.requestedAt)}. If you can read this, Shipmap can reach you.`,
    ],
    facts: [
      ['Requested by', `you, ${input.email}`],
      ['Sent through', "this instance's SMTP server"],
    ],
    action: {
      label: 'Open notifications',
      url: applicationUrl(input, 'settings/notifications'),
    },
    note: 'Alerts you turned on arrive the same way. If this landed in spam, allow the sender address.',
    why: "Sent because you asked for it. Test emails don't change any setting.",
  });
}

export interface HeadExpiryInput extends AlertScope {
  channel: { slug: string; name: string };
  sequence: number;
  expiresAt: Date;
  expired: boolean;
  /** The application's server freshness mode (ADR 0021). */
  freshnessMode: 'off' | 'monitor' | 'enforce';
  now: Date;
}

/**
 * The channel's signed head is about to expire, or did (ADR 0021). Builds
 * that enforce freshness stop updating in that channel until a new head is
 * signed, so this goes to owners and admins by default.
 */
export function headExpiryEmail(input: HeadExpiryInput): RenderedEmail {
  const { app } = names(input);
  const channel = singleLine(input.channel.name, 200);
  const when = formatUtc(input.expiresAt);
  return renderEmail({
    kind: 'alert',
    publicUrl: input.publicUrl,
    subject: input.expired
      ? `[${app}] The signed head of ${channel} expired`
      : `[${app}] The signed head of ${channel} expires ${expiresIn(input.expiresAt, input.now)}`,
    heading: input.expired ? 'A channel head expired' : 'A channel head expires soon',
    paragraphs: [
      input.expired
        ? `The signed head (sequence ${input.sequence}) of the ${channel} channel of ${app} expired on ${when}. Installations whose build enforces freshness no longer accept updates in this channel until a new head is signed.`
        : `The signed head (sequence ${input.sequence}) of the ${channel} channel of ${app} expires on ${when}. After that, installations whose build enforces freshness stop accepting updates in this channel until a new head is signed.`,
    ],
    facts: [
      ['Channel', `${channel} (${singleLine(input.channel.slug, 63)})`],
      ['Sequence', String(input.sequence)],
      ['Expires', when],
      ['Server mode', input.freshnessMode],
    ],
    action: {
      label: 'Open the channel',
      url: applicationUrl(input, `channels/${encodeURIComponent(input.channel.slug)}`),
    },
    note: input.expired
      ? 'Run `shipmap head refresh` with the freshness key (normally your CI refresh job) and check why the job stopped.'
      : 'Your refresh job should have signed a new head by now: run `shipmap head refresh` with the freshness key and check the job. Shipmap emails once more when it expires.',
    ...footer(input, 'Channel head expiring'),
  });
}
