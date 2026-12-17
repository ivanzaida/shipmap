import { randomBytes } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAppDataSource } from './data-source';
import { deliverDueEmails, enqueueEmail, purgeEmailHistory, type MailRequest } from './mail';

const databaseUrl = process.env.TEST_DATABASE_URL ?? '';
const describeIntegration = databaseUrl ? describe : describe.skip;

interface Row {
  status: string;
  attempts: number;
  body_text: string | null;
  body_html: string | null;
  last_error: string | null;
  next_attempt_at: Date | null;
  sent_at: Date | null;
}

describeIntegration('email queue (ADR 0012)', () => {
  let dataSource: DataSource;
  const now = new Date('2026-12-17T12:00:00.000Z');

  const queue = (recipient = `r-${randomBytes(3).toString('hex')}@example.test`) =>
    enqueueEmail(
      dataSource.manager,
      {
        kind: 'password_reset',
        userId: null,
        recipient,
        subject: 'Reset your Shipmap password',
        text: 'link: https://shipmap.example.test/reset-password#token=secret',
        html: '<p>secret</p>',
      },
      now,
    );
  const row = async (id: string): Promise<Row> => {
    const rows = (await dataSource.query(`SELECT * FROM email_messages WHERE id = $1`, [
      id,
    ])) as Row[];
    const found = rows[0];
    if (!found) {
      throw new Error('missing row');
    }
    return found;
  };

  beforeAll(async () => {
    dataSource = createAppDataSource(databaseUrl);
    await dataSource.initialize();
    await dataSource.runMigrations();
  });

  beforeEach(async () => {
    await dataSource.query(`DELETE FROM email_messages`);
  });

  afterAll(async () => {
    await dataSource?.destroy();
  });

  it('sends a due message once and erases its bodies', async () => {
    const id = await queue('oleh@example.test');
    const sent: MailRequest[] = [];
    const run = await deliverDueEmails(dataSource, now, (request) => {
      sent.push(request);
      return Promise.resolve({ ok: true });
    });
    expect(run).toEqual({ attempted: 1, sent: 1, retrying: 0, failed: 0 });
    expect(sent).toEqual([
      {
        to: 'oleh@example.test',
        subject: 'Reset your Shipmap password',
        text: 'link: https://shipmap.example.test/reset-password#token=secret',
        html: '<p>secret</p>',
      },
    ]);
    expect(await row(id)).toMatchObject({
      status: 'sent',
      attempts: 1,
      body_text: null,
      body_html: null,
      next_attempt_at: null,
    });
    const again = await deliverDueEmails(dataSource, new Date(now.getTime() + 3_600_000), () =>
      Promise.resolve({ ok: true }),
    );
    expect(again.attempted).toBe(0);
  });

  it('retries transient failures, then gives up after six attempts and erases the bodies', async () => {
    const id = await queue();
    const fail = () =>
      Promise.resolve({ ok: false as const, error: 'ECONNECTION', permanent: false });
    let at = now;
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const run = await deliverDueEmails(dataSource, at, fail);
      expect(run.retrying).toBe(1);
      const current = await row(id);
      expect(current).toMatchObject({
        status: 'pending',
        attempts: attempt,
        last_error: 'ECONNECTION',
      });
      expect(current.body_text).not.toBeNull();
      const next = current.next_attempt_at;
      if (!next) {
        throw new Error('expected a retry time');
      }
      expect(await deliverDueEmails(dataSource, new Date(next.getTime() - 1), fail)).toMatchObject({
        attempted: 0,
      });
      at = next;
    }
    expect(at.getTime() - now.getTime()).toBeLessThanOrEqual(30 * 60_000);
    const last = await deliverDueEmails(dataSource, at, fail);
    expect(last.failed).toBe(1);
    expect(await row(id)).toMatchObject({
      status: 'failed',
      attempts: 6,
      body_text: null,
      body_html: null,
      sent_at: null,
    });
  });

  it('gives up at once on a permanent failure', async () => {
    const id = await queue();
    const run = await deliverDueEmails(dataSource, now, () =>
      Promise.resolve({ ok: false, error: 'EENVELOPE 550', permanent: true }),
    );
    expect(run.failed).toBe(1);
    expect(await row(id)).toMatchObject({ status: 'failed', attempts: 1, body_text: null });
  });

  it('never hands one message to two concurrent runs', async () => {
    const ids = await Promise.all([queue(), queue(), queue()]);
    const seen: string[] = [];
    const slow = (request: MailRequest) =>
      new Promise<{ ok: true }>((resolve) => {
        seen.push(request.to);
        setTimeout(() => resolve({ ok: true }), 20);
      });
    const runs = await Promise.all([
      deliverDueEmails(dataSource, now, slow),
      deliverDueEmails(dataSource, now, slow),
    ]);
    expect(runs.reduce((sum, run) => sum + run.sent, 0)).toBe(3);
    expect(new Set(seen).size).toBe(3);
    expect(seen).toHaveLength(3);
    for (const id of ids) {
      expect((await row(id)).status).toBe('sent');
    }
  });

  it('refuses to keep a body once a message is no longer pending', async () => {
    const id = await queue();
    await expect(
      dataSource.query(
        `UPDATE email_messages SET status = 'failed', next_attempt_at = NULL WHERE id = $1`,
        [id],
      ),
    ).rejects.toThrow(/CHK_email_messages_body_erased/);
  });

  it('purges old sent and failed metadata but keeps pending messages', async () => {
    await queue();
    await queue();
    await deliverDueEmails(dataSource, now, () => Promise.resolve({ ok: true }));
    const pending = await queue();
    await dataSource.query(`UPDATE email_messages SET created_at = $1`, [
      new Date(now.getTime() - 40 * 86_400_000),
    ]);
    expect(await purgeEmailHistory(dataSource, now, 30)).toBe(2);
    const left = (await dataSource.query(`SELECT id FROM email_messages`)) as { id: string }[];
    expect(left.map((entry) => entry.id)).toEqual([pending]);
  });
});
