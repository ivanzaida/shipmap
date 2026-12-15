import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { runDueRollouts, type SchedulerRun } from '@shipmap/database';
import type { DataSource } from 'typeorm';
import type { WorkerEnv } from './config/env';
import { DATA_SOURCE, WORKER_CONFIG } from './providers';

export type SchedulerFunction = (dataSource: DataSource, now: Date) => Promise<SchedulerRun>;

/**
 * Periodically evaluates due automatic rollouts. PostgreSQL holds all state
 * (next evaluation time, stage, decisions), so a restarted worker simply
 * resumes; concurrent workers are safe because each rollout is evaluated
 * under row locks with SKIP LOCKED. Runs within one worker never overlap.
 */
@Injectable()
export class RolloutSchedulerJob implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(RolloutSchedulerJob.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  schedule: SchedulerFunction = (dataSource, now) => runDueRollouts(dataSource, now);

  constructor(
    @Inject(DATA_SOURCE) private readonly dataSource: DataSource,
    @Inject(WORKER_CONFIG) private readonly config: WorkerEnv,
  ) {}

  onApplicationBootstrap(): void {
    void this.runOnce();
    this.timer = setInterval(
      () => void this.runOnce(),
      this.config.SCHEDULER_INTERVAL_SECONDS * 1000,
    );
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async runOnce(now: Date = new Date()): Promise<SchedulerRun | null> {
    if (this.running) {
      return null;
    }
    this.running = true;
    try {
      const result = await this.schedule(this.dataSource, now);
      if (result.evaluated > 0) {
        this.logger.log(
          `Rollouts evaluated=${result.evaluated} started=${result.started} advanced=${result.advanced} ` +
            `completed=${result.completed} held=${result.held} paused=${result.paused}`,
        );
      }
      return result;
    } catch (error) {
      this.logger.error(
        `Rollout evaluation failed: ${error instanceof Error ? error.name : 'unknown'}`,
      );
      return null;
    } finally {
      this.running = false;
    }
  }
}
