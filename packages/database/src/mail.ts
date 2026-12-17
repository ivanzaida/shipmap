import { nextEmailAttemptAt, type EmailKind } from '@shipmap/domain';
import type { DataSource, EntityManager } from 'typeorm';
import { EmailMessageEntity } from './entities/email-message.entity';

/** A rendered email ready to queue (ADR 0012). */
export interface OutgoingEmail {
  kind: EmailKind;
  userId: string | null;
  recipient: string;
  subject: string;
  text: string;
  html: string;
}

/**
 * Queues an email in the caller's transaction, so it is sent exactly when the
 * change that caused it commits.
 */
export async function enqueueEmail(
  manager: EntityManager,
  email: OutgoingEmail,
  now: Date,
): Promise<string> {
  const saved = await manager.save(
    manager.create(EmailMessageEntity, {
      kind: email.kind,
      userId: email.userId,
      recipient: email.recipient,
      subject: email.subject,
      bodyText: email.text,
      bodyHtml: email.html,
      status: 'pending',
      attempts: 0,
      nextAttemptAt: now,
    }),
  );
  return saved.id;
}

export interface MailRequest {
  to: string;
  subject: string;
  text: string;
  html: string;
}

/** Sends one message; never throws. `permanent` failures are not retried. */
export type MailSender = (
  request: MailRequest,
) => Promise<{ ok: true } | { ok: false; error: string; permanent: boolean }>;

export interface MailRun {
  attempted: number;
  sent: number;
  retrying: number;
  failed: number;
}

/** A claimed message is not picked up again by another worker for this long. */
const LEASE_SECONDS = 300;

/**
 * Sends due messages. Claiming bumps the attempt count and leases the row,
 * so concurrent workers never send the same message twice in one lease. A
 * sent or abandoned message has its bodies erased.
 */
export async function deliverDueEmails(
  dataSource: DataSource,
  now: Date,
  send: MailSender,
  limit = 20,
): Promise<MailRun> {
  const claimed = await dataSource.query<
    {
      id: string;
      recipient: string;
      subject: string;
      body_text: string;
      body_html: string;
      attempts: number;
    }[]
  >(
    `WITH due AS (
       SELECT id FROM email_messages
        WHERE status = 'pending' AND next_attempt_at <= $1
        ORDER BY next_attempt_at LIMIT $2 FOR UPDATE SKIP LOCKED
     ), claimed AS (
       UPDATE email_messages m
          SET attempts = m.attempts + 1, last_attempt_at = $1,
              next_attempt_at = $1::timestamptz + make_interval(secs => $3)
         FROM due WHERE m.id = due.id
       RETURNING m.id, m.recipient, m.subject, m.body_text, m.body_html, m.attempts, m.next_attempt_at
     )
     SELECT id, recipient, subject, body_text, body_html, attempts FROM claimed
      ORDER BY next_attempt_at, id`,
    [now, limit, LEASE_SECONDS],
  );
  const run: MailRun = { attempted: 0, sent: 0, retrying: 0, failed: 0 };
  for (const message of claimed) {
    run.attempted += 1;
    const result = await send({
      to: message.recipient,
      subject: message.subject,
      text: message.body_text,
      html: message.body_html,
    });
    if (result.ok) {
      await finishEmail(dataSource, message.id, 'sent', null, now);
      run.sent += 1;
      continue;
    }
    const next = result.permanent ? null : nextEmailAttemptAt(message.attempts, now);
    if (next) {
      await dataSource.query(
        `UPDATE email_messages SET next_attempt_at = $2::timestamptz, last_error = $3::text
          WHERE id = $1 AND status = 'pending'`,
        [message.id, next, result.error.slice(0, 200)],
      );
      run.retrying += 1;
    } else {
      await finishEmail(dataSource, message.id, 'failed', result.error, now);
      run.failed += 1;
    }
  }
  return run;
}

async function finishEmail(
  dataSource: DataSource,
  id: string,
  status: 'sent' | 'failed',
  error: string | null,
  now: Date,
): Promise<void> {
  await dataSource.query(
    `UPDATE email_messages
        SET status = $2::text, next_attempt_at = NULL, body_text = NULL, body_html = NULL,
            last_error = $3::text,
            sent_at = CASE WHEN $2::text = 'sent' THEN $4::timestamptz ELSE NULL END
      WHERE id = $1 AND status = 'pending'`,
    [id, status, error?.slice(0, 200) ?? null, now],
  );
}

/** Deletes metadata of sent and failed messages older than the retention. */
export async function purgeEmailHistory(
  dataSource: DataSource,
  now: Date,
  retentionDays = 30,
): Promise<number> {
  // A top-level DELETE … RETURNING comes back from TypeORM as [rows, count];
  // counting in a SELECT keeps the result a plain row set.
  const rows = await dataSource.query<{ removed: number }[]>(
    `WITH removed AS (
       DELETE FROM email_messages WHERE status <> 'pending' AND created_at < $1 RETURNING 1
     )
     SELECT count(*)::int AS removed FROM removed`,
    [new Date(now.getTime() - retentionDays * 86_400_000)],
  );
  return rows[0]?.removed ?? 0;
}
