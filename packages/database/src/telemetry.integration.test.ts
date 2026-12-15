import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DataSource } from 'typeorm';
import { createAppDataSource } from './data-source';
import { purgeExpiredTelemetry } from './telemetry-retention';

const databaseUrl = process.env.TEST_DATABASE_URL ?? '';
const describeIntegration = databaseUrl ? describe : describe.skip;

async function one(dataSource: DataSource, sql: string, parameters: unknown[]): Promise<string> {
  const rows: unknown = await dataSource.query(sql, parameters);
  const row: unknown = Array.isArray(rows) ? rows[0] : undefined;
  if (typeof row !== 'object' || row === null || !('id' in row) || typeof row.id !== 'string') {
    throw new Error('Expected one row with an id');
  }
  return row.id;
}

async function count(dataSource: DataSource, sql: string, parameters: unknown[]): Promise<number> {
  const rows = (await dataSource.query(sql, parameters)) as { n: number }[];
  return rows[0]?.n ?? -1;
}

describeIntegration('update telemetry storage', () => {
  let dataSource: DataSource;
  let orgId: string;
  let appId: string;
  let installationId: string;

  const insertReport = (
    attemptId: string,
    state: string,
    receivedAt = new Date(),
    errorCode: string | null = null,
  ) =>
    dataSource.query(
      `INSERT INTO update_attempt_reports (application_id, organization_id, installation_id, attempt_id, state,
         occurred_at, received_at, app_version, error_code)
       VALUES ($1, $2, $3, $4, $5, $6, $6, '1.0.0', $7)`,
      [appId, orgId, installationId, attemptId, state, receivedAt, errorCode],
    );

  beforeAll(async () => {
    dataSource = createAppDataSource(databaseUrl);
    await dataSource.initialize();
    await dataSource.runMigrations();
    orgId = await one(
      dataSource,
      `INSERT INTO organizations (slug, name) VALUES ($1, 'T') RETURNING id`,
      [`tel-${randomBytes(4).toString('hex')}`],
    );
    appId = await one(
      dataSource,
      `INSERT INTO applications (organization_id, slug, name) VALUES ($1, 'app', 'App') RETURNING id`,
      [orgId],
    );
    const channelId = await one(
      dataSource,
      `INSERT INTO channels (application_id, slug, name) VALUES ($1, 'stable', 'S') RETURNING id`,
      [appId],
    );
    installationId = randomUUID();
    await dataSource.query(
      `INSERT INTO installations (id, application_id, organization_id, channel_id, credential_hash,
         platform, arch, package_type, current_version)
       VALUES ($1, $2, $3, $4, $5, 'windows', 'x86_64', 'msi', '1.0.0')`,
      [installationId, appId, orgId, channelId, randomBytes(32).toString('hex')],
    );
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await dataSource.destroy();
    }
  });

  it('enables update reporting by default', async () => {
    const rows = (await dataSource.query(
      `SELECT update_reporting_enabled FROM applications WHERE id = $1`,
      [appId],
    )) as { update_reporting_enabled: boolean }[];
    expect(rows[0]?.update_reporting_enabled).toBe(true);
  });

  it('deduplicates reports by installation, attempt and state', async () => {
    const attemptId = randomUUID();
    await insertReport(attemptId, 'update.download.started');
    await expect(insertReport(attemptId, 'update.download.started')).rejects.toThrow(
      /UQ_update_attempt_reports_dedup/,
    );
    await insertReport(attemptId, 'update.install.started');
  });

  it('accepts only built-in states and bounded error codes', async () => {
    await expect(insertReport(randomUUID(), 'app.opened')).rejects.toThrow(
      /CHK_update_attempt_reports_state/,
    );
    await expect(
      insertReport(randomUUID(), 'update.install.failed', new Date(), 'Has Spaces!'),
    ).rejects.toThrow(/CHK_update_attempt_reports_error_code/);
  });

  it('purges expired raw reports and attempts in batches', async () => {
    const old = new Date(Date.now() - 100 * 24 * 3600 * 1000);
    for (let i = 0; i < 7; i += 1) {
      await insertReport(randomUUID(), 'update.download.started', old);
    }
    const oldAttempt = randomUUID();
    await dataSource.query(
      `INSERT INTO update_attempts (installation_id, attempt_id, application_id, organization_id, last_state,
         source_version, first_occurred_at, last_occurred_at)
       VALUES ($1, $2, $3, $4, 'update.download.started', '1.0.0', $5, $5)`,
      [installationId, oldAttempt, appId, orgId, new Date(Date.now() - 400 * 24 * 3600 * 1000)],
    );
    const before = await count(
      dataSource,
      `SELECT count(*)::int AS n FROM update_attempt_reports`,
      [],
    );
    const result = await purgeExpiredTelemetry(
      dataSource,
      { rawReportDays: 90, attemptDays: 365 },
      new Date(),
      3,
    );
    expect(result.reportsDeleted).toBe(7);
    expect(result.attemptsDeleted).toBe(1);
    expect(
      await count(dataSource, `SELECT count(*)::int AS n FROM update_attempt_reports`, []),
    ).toBe(before - 7);
  });

  it('removes telemetry together with its installation', async () => {
    await insertReport(randomUUID(), 'update.install.succeeded');
    await dataSource.query(`DELETE FROM installations WHERE id = $1`, [installationId]);
    expect(
      await count(
        dataSource,
        `SELECT count(*)::int AS n FROM update_attempt_reports WHERE installation_id = $1`,
        [installationId],
      ),
    ).toBe(0);
  });
});
