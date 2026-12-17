import { randomBytes } from 'node:crypto';
import { createMailSender } from './mail-sender';

/** Real SMTP delivery against a local Mailpit (docker compose up mailpit). */
const SMTP_URL = process.env.TEST_SMTP_URL ?? '';
const MAILPIT_URL = process.env.TEST_MAILPIT_URL ?? '';
const describeSmtp = SMTP_URL && MAILPIT_URL ? describe : describe.skip;

interface MailpitSummary {
  ID: string;
  Subject: string;
  From: { Address: string; Name: string };
  To: { Address: string }[];
}

describeSmtp('SMTP mail sender (Mailpit)', () => {
  it('delivers text and HTML from MAIL_FROM, marked as auto-generated', async () => {
    const subject = `Reset your Shipmap password ${randomBytes(4).toString('hex')}`;
    const send = createMailSender({
      smtpUrl: SMTP_URL,
      from: 'Shipmap <shipmap@example.test>',
      allowInsecure: true,
    });
    const result = await send({
      to: 'oleh@example.test',
      subject,
      text: 'Set a new password: https://shipmap.example.test/reset-password#token=abc',
      html: '<p>Set a new password</p>',
    });
    expect(result).toEqual({ ok: true });

    const search = (await (
      await fetch(
        `${MAILPIT_URL}/api/v1/search?query=${encodeURIComponent(`subject:"${subject}"`)}`,
      )
    ).json()) as { messages: MailpitSummary[] };
    const summary = search.messages[0];
    expect(summary).toMatchObject({
      Subject: subject,
      From: { Address: 'shipmap@example.test', Name: 'Shipmap' },
      To: [{ Address: 'oleh@example.test' }],
    });
    const message = (await (
      await fetch(`${MAILPIT_URL}/api/v1/message/${summary?.ID ?? ''}`)
    ).json()) as {
      Text: string;
      HTML: string;
    };
    expect(message.Text).toContain('/reset-password#token=abc');
    expect(message.HTML).toContain('<p>Set a new password</p>');
    const headers = (await (
      await fetch(`${MAILPIT_URL}/api/v1/message/${summary?.ID ?? ''}/headers`)
    ).json()) as Record<string, string[]>;
    expect(headers['Auto-Submitted']).toEqual(['auto-generated']);
  });

  it('reports an unreachable server as a failure to retry', async () => {
    const send = createMailSender({
      smtpUrl: 'smtp://127.0.0.1:1',
      from: 'Shipmap <shipmap@example.test>',
      allowInsecure: true,
    });
    const result = await send({ to: 'a@example.test', subject: 's', text: 't', html: 'h' });
    expect(result).toMatchObject({ ok: false, permanent: false });
  });

  it('refuses to send over plain smtp when STARTTLS is required', async () => {
    const send = createMailSender({
      smtpUrl: SMTP_URL,
      from: 'Shipmap <shipmap@example.test>',
      allowInsecure: false,
    });
    const result = await send({ to: 'a@example.test', subject: 's', text: 't', html: 'h' });
    expect(result).toMatchObject({ ok: false });
  });
});
