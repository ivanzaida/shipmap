import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { purgeExpiredTelemetry, type RetentionResult } from '@shipmap/database';
import type { DataSource } from 'typeorm';
import type { WorkerEnv } from './config/env';
import { DATA_SOURCE, WORKER_CONFIG } from './providers';

export type PurgeFunction = (
  dataSource: DataSource,
  retention: { rawReportDays: number; attemptDays: number },
  now: Date,
) => Promise<RetentionResult>;

/**
 * Explicit, periodic retention of update telemetry. Runs once at startup and
 * then every RETENTION_INTERVAL_MINUTES; runs never overlap.
 */
@Injectable()
export class RetentionJob implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(RetentionJob.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  purge: PurgeFunction = purgeExpiredTelemetry;

  constructor(
    @Inject(DATA_SOURCE) private readonly dataSource: DataSource,
    @Inject(WORKER_CONFIG) private readonly config: WorkerEnv,
  ) {}

  onApplicationBootstrap(): void {
    void this.runOnce();
    this.timer = setInterval(
      () => void this.runOnce(),
      this.config.RETENTION_INTERVAL_MINUTES * 60_000,
    );
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Returns null when a previous run is still in progress or the run failed. */
  async runOnce(now: Date = new Date()): Promise<RetentionResult | null> {
    if (this.running) {
      return null;
    }
    this.running = true;
    try {
      const result = await this.purge(
        this.dataSource,
        {
          rawReportDays: this.config.TELEMETRY_RAW_RETENTION_DAYS,
          attemptDays: this.config.UPDATE_ATTEMPT_RETENTION_DAYS,
        },
        now,
      );
      if (result.reportsDeleted > 0 || result.attemptsDeleted > 0 || result.offersDeleted > 0) {
        this.logger.log(
          `Retention removed ${result.reportsDeleted} reports, ${result.attemptsDeleted} attempts and ${result.offersDeleted} offers`,
        );
      }
      return result;
    } catch (error) {
      this.logger.error(`Retention run failed: ${error instanceof Error ? error.name : 'unknown'}`);
      return null;
    } finally {
      this.running = false;
    }
  }
}
