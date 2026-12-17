import type { Role } from './authorization';
import type { EmailKind } from './email';

/**
 * Account email content (ADR 0012): plain text with a minimal HTML version,
 * no tracking, links only to PUBLIC_URL with one-time tokens after `#` so
 * they never reach a server log. Names come from users and are escaped.
 */
export interface RenderedEmail {
  kind: EmailKind;
  subject: string;
  text: string;
  html: string;
}

const ROLE_ABILITIES: Record<Role, string> = {
  owner: 'you can do everything, including renaming the organization and granting the owner role',
  admin:
    'you can manage members (not owners), applications, channels, keys, integrations, releases and rollouts, and read metrics and the audit log',
  publisher:
    'you can revoke releases and start, advance, pause and cancel rollouts, and read metrics',
  analyst: 'you can read releases, channels and update metrics',
  viewer: 'you can read releases, channels and settings',
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "24 Dec 2026 at 14:05 UTC". */
export function formatUtc(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return (
    `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()} ` +
    `at ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`
  );
}

/** "14:05 UTC". */
export function formatUtcTime(date: Date): string {
  return formatUtc(date).replace(/^.* at /, '');
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** One line for a header: control characters become spaces, length bounded. */
export function singleLine(value: string, max = 300): string {
  const visible = Array.from(value, (char) => {
    const code = char.charCodeAt(0);
    return code < 0x20 || code === 0x7f ? ' ' : char;
  }).join('');
  const flat = visible.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

const article = (role: Role) => (/^[aeiou]/.test(role) ? 'an' : 'a');

export interface EmailLayout {
  kind: EmailKind;
  subject: string;
  heading: string;
  paragraphs: string[];
  action?: { label: string; url: string };
  /** Label and value rows shown as a small table. */
  facts?: [string, string][];
  note?: string;
  why: string;
  /** A second footer line, e.g. where to turn an alert off. */
  manage?: string;
  publicUrl: string;
}

export function renderEmail(layout: EmailLayout): RenderedEmail {
  const host = new URL(layout.publicUrl).host;
  const text = [
    layout.heading,
    '',
    ...layout.paragraphs.flatMap((paragraph) => [paragraph, '']),
    ...(layout.facts?.length
      ? [...layout.facts.map(([label, value]) => `${label}: ${value}`), '']
      : []),
    ...(layout.action ? [`${layout.action.label}: ${layout.action.url}`, ''] : []),
    ...(layout.note ? [layout.note, ''] : []),
    '--',
    layout.why,
    ...(layout.manage ? [layout.manage] : []),
    host,
    '',
  ].join('\n');

  const p = (content: string, style: string) =>
    `<p style="margin:0 0 16px;${style}">${content}</p>`;
  const body = [
    p('<strong>Shipmap</strong>', 'font-size:14px;'),
    p(escapeHtml(layout.heading), 'font-size:18px;font-weight:600;'),
    ...layout.paragraphs.map((paragraph) =>
      p(escapeHtml(paragraph), 'font-size:14px;line-height:1.55;'),
    ),
    ...(layout.facts?.length
      ? [
          `<table role="presentation" style="width:100%;border-collapse:collapse;background:#f3f4f6;border:1px solid #e3e6ea;margin:0 0 16px;font-size:13px;">${layout.facts
            .map(
              ([label, value]) =>
                `<tr><td style="padding:6px 12px;color:#5b6472;width:130px;vertical-align:top;">${escapeHtml(label)}</td><td style="padding:6px 12px;">${escapeHtml(value)}</td></tr>`,
            )
            .join('')}</table>`,
        ]
      : []),
    ...(layout.action
      ? [
          p(
            `<a href="${escapeHtml(layout.action.url)}" style="display:inline-block;background:#1f5fd6;color:#ffffff;text-decoration:none;padding:9px 16px;font-size:14px;">${escapeHtml(layout.action.label)}</a>`,
            '',
          ),
          p(
            `Button not working? Open this address:<br><span style="word-break:break-all;color:#1f5fd6;">${escapeHtml(layout.action.url)}</span>`,
            'font-size:12px;color:#5b6472;',
          ),
        ]
      : []),
    ...(layout.note
      ? [p(escapeHtml(layout.note), 'font-size:13px;line-height:1.5;color:#5b6472;')]
      : []),
    `<hr style="border:none;border-top:1px solid #e3e6ea;margin:8px 0 12px;">`,
    p(
      [layout.why, ...(layout.manage ? [layout.manage] : []), host].map(escapeHtml).join('<br>'),
      'font-size:11px;color:#8a919c;',
    ),
  ].join('\n');
  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(layout.subject)}</title></head>
<body style="margin:0;padding:24px;background:#f3f4f6;font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#14181f;">
<div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e3e6ea;padding:32px;">
${body}
</div>
</body></html>
`;
  return { kind: layout.kind, subject: singleLine(layout.subject), text, html };
}

export function invitationEmail(input: {
  publicUrl: string;
  organizationName: string;
  inviterName: string;
  role: Role;
  activationToken: string;
  expiresAt: Date;
}): RenderedEmail {
  const org = singleLine(input.organizationName, 200);
  const inviter = singleLine(input.inviterName, 200);
  return renderEmail({
    kind: 'invitation',
    publicUrl: input.publicUrl,
    subject: `${inviter} added you to ${org} on Shipmap`,
    heading: `You're invited to ${org}`,
    paragraphs: [
      `${inviter} added you to ${org} as ${article(input.role)} ${input.role}: ${ROLE_ABILITIES[input.role]}. Choose a password to activate your account.`,
    ],
    action: {
      label: 'Activate your account',
      url: `${input.publicUrl}/activate#token=${encodeURIComponent(input.activationToken)}`,
    },
    note:
      `The link works once and expires on ${formatUtc(input.expiresAt)}. If it has expired, ask ${inviter} ` +
      `or another owner or admin of ${org} for a new one. Not expecting this? Ignore it; nothing happens until the link is used.`,
    why: `Sent because an admin of ${org} added this address. Account emails can't be turned off.`,
  });
}

export function addedToOrganizationEmail(input: {
  publicUrl: string;
  organizationName: string;
  inviterName: string;
  role: Role;
}): RenderedEmail {
  const org = singleLine(input.organizationName, 200);
  const inviter = singleLine(input.inviterName, 200);
  return renderEmail({
    kind: 'added_to_organization',
    publicUrl: input.publicUrl,
    subject: `${inviter} added you to ${org} on Shipmap`,
    heading: `You now have access to ${org}`,
    paragraphs: [
      `${inviter} added you to ${org} as ${article(input.role)} ${input.role}: ${ROLE_ABILITIES[input.role]}. Sign in with the password of your existing Shipmap account.`,
    ],
    action: { label: 'Open Shipmap', url: `${input.publicUrl}/` },
    note: 'Your other organizations are unchanged; switch between them from the organization menu.',
    why: `Sent because an admin of ${org} added this address. Account emails can't be turned off.`,
  });
}

export function passwordResetEmail(input: {
  publicUrl: string;
  email: string;
  resetToken: string;
  expiresAt: Date;
}): RenderedEmail {
  return renderEmail({
    kind: 'password_reset',
    publicUrl: input.publicUrl,
    subject: 'Reset your Shipmap password',
    heading: 'Reset your password',
    paragraphs: [
      `Someone asked to reset the password of the Shipmap account ${input.email}. If it was you, choose a new password.`,
    ],
    action: {
      label: 'Set a new password',
      url: `${input.publicUrl}/reset-password#token=${encodeURIComponent(input.resetToken)}`,
    },
    note:
      `The link works once and expires in 1 hour, at ${formatUtcTime(input.expiresAt)}. Setting a password signs you out ` +
      "on every device. If it wasn't you, ignore this email: your password stays as it is.",
    why: "Sent because a password reset was requested for this address. Account emails can't be turned off.",
  });
}

export function passwordChangedEmail(input: {
  publicUrl: string;
  email: string;
  changedAt: Date;
  how: 'account' | 'reset';
}): RenderedEmail {
  const how = input.how === 'reset' ? 'with a reset link' : 'in Account';
  return renderEmail({
    kind: 'password_changed',
    publicUrl: input.publicUrl,
    subject: 'Your Shipmap password was changed',
    heading: 'Your password was changed',
    paragraphs: [
      `The password of the Shipmap account ${input.email} was changed on ${formatUtc(input.changedAt)} ${how}. ` +
        (input.how === 'reset'
          ? 'Every session of the account was signed out.'
          : 'Every other session of the account was signed out.'),
    ],
    action: { label: 'Reset your password', url: `${input.publicUrl}/forgot-password` },
    note: "If it wasn't you, reset your password now and tell an owner or admin of your organization; someone may have access to your email.",
    why: "Sent whenever the password of this account changes, in Account or with a reset link. Account emails can't be turned off.",
  });
}
