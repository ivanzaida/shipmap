import { Inject, Injectable } from '@nestjs/common';
import type { MetricsOverview, UpdateFunnel, UpdateMetrics } from '@shipmap/contracts';
import { rateBps } from '@shipmap/domain';
import type { DataSource } from 'typeorm';
import { AccessService } from '../access/access.service';
import type { Actor } from '../auth/current.decorator';
import { CLOCK, DATA_SOURCE, type Clock } from '../providers';

const DAY_MS = 24 * 60 * 60 * 1000;
const OVERDUE_MS = DAY_MS;

interface Window {
  from: Date;
  to: Date;
  days: number;
}

function int(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : 0;
}

/**
 * Release metrics (HANDOVER §11). Every share and rate is returned with its
 * denominator, window and generation time; eligibility, offers, downloads and
 * installs are never conflated. Queries are tenant-scoped by application.
 */
@Injectable()
export class MetricsService {
  constructor(
    @Inject(DATA_SOURCE) private readonly dataSource: DataSource,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly access: AccessService,
  ) {}

  private window(days: number): Window {
    const to = this.clock.now();
    return { from: new Date(to.getTime() - days * DAY_MS), to, days };
  }

  async overview(actor: Actor, applicationId: string, days: number): Promise<MetricsOverview> {
    await this.access.requireApplication(actor.principal, applicationId, 'metrics.read');
    const window = this.window(days);
    const params = [applicationId, window.from];
    const [totals, versions, platforms, channels] = await Promise.all([
      this.dataSource.query(
        `SELECT count(*) FILTER (WHERE last_seen_at >= $2) AS active, count(*) AS registered
           FROM installations WHERE application_id = $1`,
        params,
      ) as Promise<{ active: string; registered: string }[]>,
      this.dataSource.query(
        `SELECT current_version AS version, count(*) AS n FROM installations
          WHERE application_id = $1 AND last_seen_at >= $2
          GROUP BY current_version ORDER BY n DESC, current_version LIMIT 50`,
        params,
      ) as Promise<{ version: string; n: string }[]>,
      this.dataSource.query(
        `SELECT platform, arch, count(*) AS n FROM installations
          WHERE application_id = $1 AND last_seen_at >= $2
          GROUP BY platform, arch ORDER BY n DESC`,
        params,
      ) as Promise<{ platform: string; arch: string; n: string }[]>,
      this.dataSource.query(
        `SELECT c.id AS channel_id, c.slug, count(i.id) AS n FROM channels c
           LEFT JOIN installations i ON i.channel_id = c.id AND i.last_seen_at >= $2
          WHERE c.application_id = $1 GROUP BY c.id, c.slug ORDER BY n DESC, c.slug`,
        params,
      ) as Promise<{ channel_id: string; slug: string; n: string }[]>,
    ]);
    const active = int(totals[0]?.active);
    return {
      applicationId,
      generatedAt: window.to.toISOString(),
      window: { from: window.from.toISOString(), to: window.to.toISOString(), days },
      activeInstallations: active,
      registeredInstallations: int(totals[0]?.registered),
      versions: versions.map((row) => ({
        version: row.version,
        installations: int(row.n),
        shareBps: rateBps(int(row.n), active) ?? 0,
      })),
      platforms: platforms.map((row) => ({
        platform: row.platform,
        arch: row.arch,
        installations: int(row.n),
      })),
      channels: channels.map((row) => ({
        channelId: row.channel_id,
        slug: row.slug,
        installations: int(row.n),
      })),
    };
  }

  async updates(
    actor: Actor,
    applicationId: string,
    days: number,
    filter: { releaseId?: string; rolloutId?: string },
  ): Promise<UpdateMetrics> {
    await this.access.requireApplication(actor.principal, applicationId, 'metrics.read');
    const window = this.window(days);
    const overdueBefore = new Date(window.to.getTime() - OVERDUE_MS);
    const where = [`a.application_id = $1`];
    const params: unknown[] = [applicationId, window.from, overdueBefore];
    if (filter.releaseId) {
      params.push(filter.releaseId);
      where.push(`a.release_id = $${params.length}`);
    }
    if (filter.rolloutId) {
      params.push(filter.rolloutId);
      where.push(`a.rollout_id = $${params.length}`);
    }
    const scope = where.join(' AND ');

    const [totals, byRelease, errors] = await Promise.all([
      this.dataSource.query(
        `SELECT
           count(*) FILTER (WHERE a.outcome = 'succeeded' AND a.outcome_at >= $2) AS succeeded,
           count(*) FILTER (WHERE a.outcome = 'failed' AND a.outcome_at >= $2) AS failed,
           count(*) FILTER (WHERE a.outcome IS NULL AND a.first_occurred_at >= $2) AS pending,
           count(*) FILTER (WHERE a.outcome IS NULL AND a.first_occurred_at >= $2
                              AND a.last_occurred_at < $3) AS overdue
         FROM update_attempts a WHERE ${scope}`,
        params,
      ) as Promise<{ succeeded: string; failed: string; pending: string; overdue: string }[]>,
      this.dataSource.query(
        `SELECT a.release_id, r.version,
           count(*) FILTER (WHERE a.outcome = 'succeeded' AND a.outcome_at >= $2) AS succeeded,
           count(*) FILTER (WHERE a.outcome = 'failed' AND a.outcome_at >= $2) AS failed,
           count(*) FILTER (WHERE a.outcome IS NULL AND a.first_occurred_at >= $2) AS pending
         FROM update_attempts a JOIN releases r ON r.id = a.release_id
         WHERE ${scope} AND a.release_id IS NOT NULL AND $3::timestamptz IS NOT NULL
           AND (a.outcome_at >= $2 OR (a.outcome IS NULL AND a.first_occurred_at >= $2))
         GROUP BY a.release_id, r.version ORDER BY r.version DESC LIMIT 50`,
        params,
      ) as Promise<
        {
          release_id: string;
          version: string;
          succeeded: string;
          failed: string;
          pending: string;
        }[]
      >,
      this.dataSource.query(
        `SELECT a.error_code, count(*) AS n FROM update_attempts a
          WHERE ${scope} AND a.outcome = 'failed' AND a.outcome_at >= $2 AND a.error_code IS NOT NULL
            AND $3::timestamptz IS NOT NULL
          GROUP BY a.error_code ORDER BY n DESC, a.error_code LIMIT 10`,
        params,
      ) as Promise<{ error_code: string; n: string }[]>,
    ]);
    const succeeded = int(totals[0]?.succeeded);
    const failed = int(totals[0]?.failed);
    const terminal = succeeded + failed;
    return {
      applicationId,
      generatedAt: window.to.toISOString(),
      window: { from: window.from.toISOString(), to: window.to.toISOString(), days },
      filter: { releaseId: filter.releaseId ?? null, rolloutId: filter.rolloutId ?? null },
      terminalAttempts: terminal,
      succeeded,
      failed,
      successRateBps: rateBps(succeeded, terminal),
      failureRateBps: rateBps(failed, terminal),
      pendingAttempts: int(totals[0]?.pending),
      overduePendingAttempts: int(totals[0]?.overdue),
      byRelease: byRelease.map((row) => ({
        releaseId: row.release_id,
        version: row.version,
        succeeded: int(row.succeeded),
        failed: int(row.failed),
        pending: int(row.pending),
      })),
      topErrors: errors.map((row) => ({ errorCode: row.error_code, attempts: int(row.n) })),
    };
  }

  /**
   * Offer → install funnel (ADR 0016). The cohort is the installations the
   * server offered a release during the window (`update_offers`); later
   * stages count only those installations, from the attempt projection
   * (`update_attempts`), never from raw reports.
   */
  async funnel(
    actor: Actor,
    applicationId: string,
    days: number,
    filter: { releaseId?: string; rolloutId?: string },
  ): Promise<UpdateFunnel> {
    await this.access.requireApplication(actor.principal, applicationId, 'metrics.read');
    const window = this.window(days);
    const where = [`o.application_id = $1`, `o.last_offered_at >= $2`];
    const params: unknown[] = [applicationId, window.from];
    if (filter.releaseId) {
      params.push(filter.releaseId);
      where.push(`o.release_id = $${params.length}`);
    }
    if (filter.rolloutId) {
      params.push(filter.rolloutId);
      where.push(`o.rollout_id = $${params.length}`);
    }
    const cohort = `
      WITH per_installation AS (
        SELECT o.release_id, o.installation_id,
               count(a.attempt_id) > 0 AS started,
               COALESCE(bool_or(a.outcome = 'succeeded'), false) AS succeeded,
               COALESCE(bool_or(a.outcome = 'failed'), false) AS failed
          FROM update_offers o
          LEFT JOIN update_attempts a
            ON a.installation_id = o.installation_id AND a.release_id = o.release_id
         WHERE ${where.join(' AND ')}
         GROUP BY o.release_id, o.installation_id
      )`;
    const stages = `count(*) AS offered,
           count(*) FILTER (WHERE p.started) AS started,
           count(*) FILTER (WHERE p.succeeded) AS succeeded,
           count(*) FILTER (WHERE p.failed AND NOT p.succeeded) AS failed`;
    type Stages = { offered: string; started: string; succeeded: string; failed: string };
    const [totals, byRelease] = await Promise.all([
      this.dataSource.query(
        `${cohort} SELECT ${stages} FROM per_installation p`,
        params,
      ) as Promise<Stages[]>,
      this.dataSource.query(
        `${cohort}
         SELECT p.release_id, r.version, ${stages}
           FROM per_installation p JOIN releases r ON r.id = p.release_id
          GROUP BY p.release_id, r.version, r.version_precedence
          ORDER BY r.version_precedence DESC LIMIT 50`,
        params,
      ) as Promise<(Stages & { release_id: string; version: string })[]>,
    ]);
    const offered = int(totals[0]?.offered);
    const started = int(totals[0]?.started);
    const succeeded = int(totals[0]?.succeeded);
    return {
      applicationId,
      generatedAt: window.to.toISOString(),
      window: { from: window.from.toISOString(), to: window.to.toISOString(), days },
      filter: { releaseId: filter.releaseId ?? null, rolloutId: filter.rolloutId ?? null },
      offered,
      started,
      succeeded,
      failed: int(totals[0]?.failed),
      startRateBps: rateBps(started, offered),
      installRateBps: rateBps(succeeded, offered),
      byRelease: byRelease.map((row) => ({
        releaseId: row.release_id,
        version: row.version,
        offered: int(row.offered),
        started: int(row.started),
        succeeded: int(row.succeeded),
        failed: int(row.failed),
      })),
    };
  }
}
