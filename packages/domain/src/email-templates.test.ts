import { describe, expect, it } from 'vitest';
import {
  addedToOrganizationEmail,
  escapeHtml,
  formatUtc,
  invitationEmail,
  passwordChangedEmail,
  passwordResetEmail,
  singleLine,
} from './email-templates';

const publicUrl = 'https://shipmap.example.test';

describe('account email templates', () => {
  it('puts the activation token after # and escapes names in HTML', () => {
    const email = invitationEmail({
      publicUrl,
      organizationName: 'Acme <script>alert(1)</script>',
      inviterName: 'Dana "Ops" & co',
      role: 'analyst',
      activationToken: 'tok_abc+/=',
      expiresAt: new Date('2026-12-24T14:05:00.000Z'),
    });
    expect(email.kind).toBe('invitation');
    expect(email.text).toContain(`${publicUrl}/activate#token=tok_abc%2B%2F%3D`);
    expect(email.text).not.toContain('?token=');
    expect(email.text).toContain(
      'as an analyst: you can read releases, channels and update metrics',
    );
    expect(email.text).toContain('expires on 24 Dec 2026 at 14:05 UTC');
    expect(email.html).not.toContain('<script>');
    expect(email.html).toContain('Acme &lt;script&gt;');
    expect(email.html).toContain('Dana &quot;Ops&quot; &amp; co');
    expect(email.subject).toBe(
      'Dana "Ops" & co added you to Acme <script>alert(1)</script> on Shipmap',
    );
  });

  it('keeps the subject on one line whatever the names contain', () => {
    const email = addedToOrganizationEmail({
      publicUrl,
      organizationName: 'Acme\r\nBcc: victim@example.test',
      inviterName: 'Dana',
      role: 'publisher',
    });
    expect(email.subject).not.toMatch(/[\r\n]/);
    expect(email.subject).toBe('Dana added you to Acme Bcc: victim@example.test on Shipmap');
    expect(email.text).toContain(`Open Shipmap: ${publicUrl}/`);
  });

  it('links a reset with the token after # and says when it expires', () => {
    const email = passwordResetEmail({
      publicUrl,
      email: 'oleh@example.test',
      resetToken: 'reset-token',
      expiresAt: new Date('2026-12-17T15:05:00.000Z'),
    });
    expect(email.text).toContain(`${publicUrl}/reset-password#token=reset-token`);
    expect(email.text).toContain('expires in 1 hour, at 15:05 UTC');
  });

  it('says how the password was changed and links to a new reset', () => {
    const changedAt = new Date('2026-12-17T14:12:00.000Z');
    const viaReset = passwordChangedEmail({
      publicUrl,
      email: 'a@example.test',
      changedAt,
      how: 'reset',
    });
    expect(viaReset.text).toContain('changed on 17 Dec 2026 at 14:12 UTC with a reset link');
    expect(viaReset.text).toContain(`${publicUrl}/forgot-password`);
    const viaAccount = passwordChangedEmail({
      publicUrl,
      email: 'a@example.test',
      changedAt,
      how: 'account',
    });
    expect(viaAccount.text).toContain('in Account. Every other session');
  });

  it('never adds tracking: every link points to PUBLIC_URL', () => {
    const email = invitationEmail({
      publicUrl,
      organizationName: 'Acme',
      inviterName: 'Dana',
      role: 'viewer',
      activationToken: 't',
      expiresAt: new Date(),
    });
    const links = [...email.html.matchAll(/(?:href|src)="([^"]+)"/g)].map((match) => match[1]);
    expect(links.length).toBeGreaterThan(0);
    expect(links.every((link) => link?.startsWith(publicUrl))).toBe(true);
    expect(email.html).not.toContain('<img');
  });
});

describe('helpers', () => {
  it('formats UTC times and escapes HTML', () => {
    expect(formatUtc(new Date('2026-01-05T03:07:00.000Z'))).toBe('5 Jan 2026 at 03:07 UTC');
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe(
      '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;',
    );
    expect(singleLine('a'.repeat(400)).length).toBe(300);
  });
});
