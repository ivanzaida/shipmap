import type { MailSender } from '@shipmap/database';
import { isPermanentSmtpFailure } from '@shipmap/domain';
import { createTransport } from 'nodemailer';

export interface SmtpOptions {
  host: string;
  port: number;
  secure: boolean;
  requireTLS: boolean;
  auth?: { user: string; pass: string };
  connectionTimeout: number;
  greetingTimeout: number;
  socketTimeout: number;
}

/**
 * Transport settings from SMTP_URL (ADR 0012): `smtps://` is implicit TLS
 * (default port 465), `smtp://` must upgrade with STARTTLS (default port 587)
 * unless insecure delivery is explicitly allowed for a local catcher.
 */
export function smtpOptions(smtpUrl: string, allowInsecure: boolean): SmtpOptions {
  const url = new URL(smtpUrl);
  if (url.protocol !== 'smtp:' && url.protocol !== 'smtps:') {
    throw new Error('SMTP_URL must start with smtp:// or smtps://');
  }
  const secure = url.protocol === 'smtps:';
  const options: SmtpOptions = {
    host: url.hostname,
    port: url.port ? Number(url.port) : secure ? 465 : 587,
    secure,
    requireTLS: !secure && !allowInsecure,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 30_000,
  };
  if (url.username) {
    options.auth = {
      user: decodeURIComponent(url.username),
      pass: decodeURIComponent(url.password),
    };
  }
  return options;
}

function failureOf(error: unknown): { error: string; permanent: boolean } {
  if (!(error instanceof Error)) {
    return { error: 'unknown error', permanent: false };
  }
  const responseCode =
    'responseCode' in error && typeof error.responseCode === 'number'
      ? error.responseCode
      : undefined;
  const code = 'code' in error && typeof error.code === 'string' ? error.code : error.name;
  return {
    error: responseCode ? `${code} ${responseCode}` : code,
    permanent: isPermanentSmtpFailure(responseCode),
  };
}

/** Sends through SMTP; errors become results so the queue decides retries. */
export function createMailSender(options: {
  smtpUrl: string;
  from: string;
  allowInsecure: boolean;
}): MailSender {
  const transport = createTransport(smtpOptions(options.smtpUrl, options.allowInsecure));
  return async (request) => {
    try {
      await transport.sendMail({
        from: options.from,
        to: request.to,
        subject: request.subject,
        text: request.text,
        html: request.html,
        headers: { 'Auto-Submitted': 'auto-generated' },
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, ...failureOf(error) };
    }
  };
}
