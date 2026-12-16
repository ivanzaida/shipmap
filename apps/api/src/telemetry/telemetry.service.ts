import { Inject, Injectable } from '@nestjs/common';
import {
  UpdateAttemptStateSchema,
  type ReportUpdateAttemptsRequest,
  type ReportUpdateAttemptsResponse,
} from '@shipmap/contracts';
import {
  ApplicationEntity,
  InstallationEntity,
  ReleaseEntity,
  RolloutEntity,
  UpdateAttemptEntity,
} from '@shipmap/database';
import {
  mergeAttempt,
  normalizeOccurredAt,
  type AttemptProjection,
  type AttemptReport,
} from '@shipmap/domain';
import { In, type DataSource, type EntityManager } from 'typeorm';
import type { ClientCaller } from '../auth/current.decorator';
import { RATE_LIMITER, type RateLimiter } from '../auth/rate-limiter';
import { ApiError } from '../common/api-error';
import type { ApiEnv } from '../config/env';
import { API_CONFIG, CLOCK, DATA_SOURCE, type Clock } from '../providers';

type Rejection = ReportUpdateAttemptsResponse['rejected'][number];

interface ValidReport extends AttemptReport {
  attemptId: string;
}

/**
 * Update-attempt ingestion (HANDOVER §11, ADR 0006). Application and
 * installation come from the credential; reports are validated against the
 * application's releases and rollouts, stored idempotently, and folded into
 * the per-attempt projection with the pure domain merge, so duplicates and
 * out-of-order delivery never inflate metrics. Telemetry is never used for
 * security decisions.
 */
@Injectable()
export class TelemetryService {
  constructor(
    @Inject(DATA_SOURCE) private readonly dataSource: DataSource,
    @Inject(API_CONFIG) private readonly config: ApiEnv,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(RATE_LIMITER) private readonly rateLimiter: RateLimiter,
  ) {}

  async ingest(
    caller: ClientCaller,
    input: ReportUpdateAttemptsRequest,
  ): Promise<ReportUpdateAttemptsResponse> {
    const { installationId, applicationId } = caller.principal;
    const allowed = await this.rateLimiter.consume(
      `reports:${installationId}`,
      this.config.UPDATE_REPORT_RATE_LIMIT_PER_HOUR,
      3600,
    );
    if (!allowed) {
      throw ApiError.rateLimited();
    }
    const application = await this.dataSource.manager.findOneByOrFail(ApplicationEntity, {
      id: applicationId,
    });
    if (!application.updateReportingEnabled) {
      return { accepted: 0, duplicates: 0, rejected: [], reportingDisabled: true };
    }

    const receivedAt = this.clock.now();
    const { valid, rejected } = await this.validate(applicationId, input, receivedAt);
    if (valid.length === 0) {
      return { accepted: 0, duplicates: 0, rejected, reportingDisabled: false };
    }
    // Charged per valid report, so a flood of installations cannot grow the
    // tables without bound. Exhaustion only delays health data, and health
    // gates hold rather than advance without data.
    const withinQuota = await this.rateLimiter.consume(
      `reports:application:${applicationId}`,
      this.config.UPDATE_REPORT_QUOTA_PER_APPLICATION_PER_DAY,
      86_400,
      valid.length,
    );
    if (!withinQuota) {
      throw ApiError.rateLimited(
        'report_quota_exceeded',
        'The application has reached its daily update report quota',
      );
    }

    const accepted = await this.dataSource.transaction(async (manager) => {
      const installation = await manager.findOneBy(InstallationEntity, { id: installationId });
      if (!installation) {
        throw ApiError.unauthorized('invalid_installation_credential', 'Installation not found');
      }
      const stored = await this.storeRaw(
        manager,
        installation,
        input.sdkVersion ?? null,
        valid,
        receivedAt,
      );
      await this.project(manager, installation, stored);
      return stored.length;
    });
    return {
      accepted,
      duplicates: valid.length - accepted,
      rejected,
      reportingDisabled: false,
    };
  }

  private async validate(
    applicationId: string,
    input: ReportUpdateAttemptsRequest,
    receivedAt: Date,
  ): Promise<{ valid: ValidReport[]; rejected: Rejection[] }> {
    const releaseIds = [
      ...new Set(input.reports.flatMap((r) => (r.releaseId ? [r.releaseId] : []))),
    ];
    const rolloutIds = [
      ...new Set(input.reports.flatMap((r) => (r.rolloutId ? [r.rolloutId] : []))),
    ];
    const releases = releaseIds.length
      ? await this.dataSource.manager.find(ReleaseEntity, {
          where: { id: In(releaseIds), applicationId },
          select: { id: true },
        })
      : [];
    const rollouts = rolloutIds.length
      ? await this.dataSource.manager.find(RolloutEntity, {
          where: { id: In(rolloutIds), applicationId },
          select: { id: true, releaseId: true },
        })
      : [];
    const knownReleases = new Set(releases.map((release) => release.id));
    const rolloutRelease = new Map(rollouts.map((rollout) => [rollout.id, rollout.releaseId]));

    const valid: ValidReport[] = [];
    const rejected: Rejection[] = [];
    input.reports.forEach((report, index) => {
      const occurredAt = normalizeOccurredAt(new Date(report.occurredAt), receivedAt);
      if (!occurredAt) {
        rejected.push({ index, code: 'too_old' });
        return;
      }
      if (report.releaseId && !knownReleases.has(report.releaseId)) {
        rejected.push({ index, code: 'unknown_release' });
        return;
      }
      if (report.rolloutId) {
        const release = rolloutRelease.get(report.rolloutId);
        if (!release || (report.releaseId !== undefined && release !== report.releaseId)) {
          rejected.push({ index, code: 'unknown_rollout' });
          return;
        }
      }
      valid.push({
        attemptId: report.attemptId,
        state: report.state,
        occurredAt,
        appVersion: report.appVersion,
        releaseId: report.releaseId ?? null,
        rolloutId: report.rolloutId ?? null,
        errorCode: report.errorCode ?? null,
      });
    });
    return { valid, rejected };
  }

  /** Inserts raw reports, skipping exact duplicates; returns only new ones. */
  private async storeRaw(
    manager: EntityManager,
    installation: InstallationEntity,
    sdkVersion: string | null,
    reports: ValidReport[],
    receivedAt: Date,
  ): Promise<ValidReport[]> {
    const values: unknown[] = [];
    const rows = reports.map((report, index) => {
      const base = index * 13;
      values.push(
        installation.applicationId,
        installation.organizationId,
        installation.id,
        report.attemptId,
        report.state,
        report.occurredAt,
        receivedAt,
        report.appVersion,
        sdkVersion,
        report.releaseId,
        report.rolloutId,
        report.errorCode,
        index,
      );
      const placeholders = Array.from({ length: 12 }, (_, i) => `$${base + i + 1}`).join(', ');
      return `(${placeholders}, $${base + 13}::int)`;
    });
    const inserted = (await manager.query(
      `WITH incoming (application_id, organization_id, installation_id, attempt_id, state, occurred_at,
                      received_at, app_version, sdk_version, release_id, rollout_id, error_code, idx) AS (
         VALUES ${rows.join(', ')}
       )
       INSERT INTO update_attempt_reports (application_id, organization_id, installation_id, attempt_id, state,
         occurred_at, received_at, app_version, sdk_version, release_id, rollout_id, error_code)
       SELECT DISTINCT ON (installation_id::uuid, attempt_id::uuid, state)
              application_id::uuid, organization_id::uuid, installation_id::uuid, attempt_id::uuid, state,
              occurred_at::timestamptz, received_at::timestamptz, app_version, sdk_version,
              release_id::uuid, rollout_id::uuid, error_code
         FROM incoming
        ORDER BY installation_id::uuid, attempt_id::uuid, state, idx
       ON CONFLICT ON CONSTRAINT "UQ_update_attempt_reports_dedup" DO NOTHING
       RETURNING attempt_id, state`,
      values,
    )) as { attempt_id: string; state: string }[];
    const fresh = new Set(inserted.map((row) => `${row.attempt_id}|${row.state}`));
    const seen = new Set<string>();
    return reports.filter((report) => {
      const key = `${report.attemptId}|${report.state}`;
      if (!fresh.has(key) || seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
  }

  /** Folds new reports into each attempt's projection under a row lock. */
  private async project(
    manager: EntityManager,
    installation: InstallationEntity,
    reports: ValidReport[],
  ): Promise<void> {
    const byAttempt = new Map<string, ValidReport[]>();
    for (const report of reports) {
      byAttempt.set(report.attemptId, [...(byAttempt.get(report.attemptId) ?? []), report]);
    }
    // Lock attempts in a consistent order to avoid deadlocks between batches.
    for (const attemptId of [...byAttempt.keys()].sort()) {
      const attemptReports = byAttempt.get(attemptId) ?? [];
      const first = attemptReports[0];
      if (!first) {
        continue;
      }
      const seed = mergeAttempt(null, first);
      await manager
        .createQueryBuilder()
        .insert()
        .into(UpdateAttemptEntity)
        .values(this.row(installation, attemptId, seed))
        .orIgnore()
        .execute();
      const current = await manager
        .getRepository(UpdateAttemptEntity)
        .createQueryBuilder('a')
        .setLock('pessimistic_write')
        .where('a.installation_id = :installationId AND a.attempt_id = :attemptId', {
          installationId: installation.id,
          attemptId,
        })
        .getOneOrFail();
      const merged = attemptReports.reduce<AttemptProjection>(
        (projection, report) => mergeAttempt(projection, report),
        this.projection(current),
      );
      await manager.update(
        UpdateAttemptEntity,
        { installationId: installation.id, attemptId },
        this.row(installation, attemptId, merged),
      );
    }
  }

  private projection(entity: UpdateAttemptEntity): AttemptProjection {
    return {
      lastState: UpdateAttemptStateSchema.parse(entity.lastState),
      outcome: entity.outcome,
      outcomeAt: entity.outcomeAt,
      errorCode: entity.errorCode,
      releaseId: entity.releaseId,
      rolloutId: entity.rolloutId,
      sourceVersion: entity.sourceVersion,
      firstOccurredAt: entity.firstOccurredAt,
      lastOccurredAt: entity.lastOccurredAt,
    };
  }

  private row(installation: InstallationEntity, attemptId: string, projection: AttemptProjection) {
    return {
      installationId: installation.id,
      attemptId,
      applicationId: installation.applicationId,
      organizationId: installation.organizationId,
      releaseId: projection.releaseId,
      rolloutId: projection.rolloutId,
      lastState: projection.lastState,
      outcome: projection.outcome,
      outcomeAt: projection.outcomeAt,
      errorCode: projection.errorCode,
      sourceVersion: projection.sourceVersion,
      firstOccurredAt: projection.firstOccurredAt,
      lastOccurredAt: projection.lastOccurredAt,
    };
  }
}
