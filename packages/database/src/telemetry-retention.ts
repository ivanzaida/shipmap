import type { DataSource } from 'typeorm';

export interface TelemetryRetention {
  /** Raw update-attempt reports older than this are deleted. */
  rawReportDays: number;
  /**
   * Attempt projections whose last activity is older than this are deleted,
   * and so are offer records whose last offer is older (ADR 0016).
   */
  attemptDays: number;
}

export interface RetentionResult {
  reportsDeleted: number;
  attemptsDeleted: number;
  offersDeleted: number;
}

/**
 * Explicit retention for update telemetry (HANDOVER §11). Deletes in bounded
 * batches so a large backlog never holds long locks.
 */
export async function purgeExpiredTelemetry(
  dataSource: DataSource,
  retention: TelemetryRetention,
  now: Date,
  batchSize = 5000,
): Promise<RetentionResult> {
  const day = 24 * 60 * 60 * 1000;
  const reportCutoff = new Date(now.getTime() - retention.rawReportDays * day);
  const attemptCutoff = new Date(now.getTime() - retention.attemptDays * day);
  const result: RetentionResult = { reportsDeleted: 0, attemptsDeleted: 0, offersDeleted: 0 };

  for (;;) {
    const deleted: unknown = await dataSource.query(
      `DELETE FROM update_attempt_reports WHERE id IN (
         SELECT id FROM update_attempt_reports WHERE received_at < $1 LIMIT $2
       )`,
      [reportCutoff, batchSize],
    );
    const count = affected(deleted);
    result.reportsDeleted += count;
    if (count < batchSize) {
      break;
    }
  }
  for (;;) {
    const deleted: unknown = await dataSource.query(
      `DELETE FROM update_attempts WHERE (installation_id, attempt_id) IN (
         SELECT installation_id, attempt_id FROM update_attempts WHERE last_occurred_at < $1 LIMIT $2
       )`,
      [attemptCutoff, batchSize],
    );
    const count = affected(deleted);
    result.attemptsDeleted += count;
    if (count < batchSize) {
      break;
    }
  }
  for (;;) {
    const deleted: unknown = await dataSource.query(
      `DELETE FROM update_offers WHERE (installation_id, release_id) IN (
         SELECT installation_id, release_id FROM update_offers WHERE last_offered_at < $1 LIMIT $2
       )`,
      [attemptCutoff, batchSize],
    );
    const count = affected(deleted);
    result.offersDeleted += count;
    if (count < batchSize) {
      break;
    }
  }
  return result;
}

/** TypeORM's postgres driver returns `[rows, affectedCount]` for DELETE. */
function affected(result: unknown): number {
  if (Array.isArray(result) && typeof result[1] === 'number') {
    return result[1];
  }
  return 0;
}
