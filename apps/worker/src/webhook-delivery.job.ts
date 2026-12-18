import {
  Inject,
  Injectable,
  Logger,
  type BeforeApplicationShutdown,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import {
  deliverDueWebhooks,
  fanOutWebhookEvents,
  purgeWebhookHistory,
  type WebhookSender,
} from '@shipmap/database';
import type { DataSource } from 'typeorm';
import type { WorkerEnv } from './config/env';
import { errorLabel } from './error-label';
import { JobSchedule } from './job-schedule';
import { DATA_SOURCE, WORKER_CONFIG } from './providers';
import { createWebhookSender } from './webhook-sender';

const PURGE_INTERVAL_MS = 60 * 60_000;

/**
 * Fans webhook events out of the outbox and delivers due deliveries every
 * WEBHOOK_DELIVERY_INTERVAL_SECONDS (ADR 0011); prunes finished deliveries
 * hourly. Runs never overlap; concurrent workers are safe (SKIP LOCKED and
 * delivery leases).
 */
@Injectable()
export class WebhookDeliveryJob implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(WebhookDeliveryJob.name);
  private readonly schedule = new JobSchedule();
  private running = false;
  send: WebhookSender;

  constructor(
    @Inject(DATA_SOURCE) private readonly dataSource: DataSource,
    @Inject(WORKER_CONFIG) private readonly config: WorkerEnv,
  ) {
    this.send = createWebhookSender({
      allowPrivateTargets: config.WEBHOOK_ALLOW_PRIVATE_TARGETS,
      allowInsecureHttp: config.WEBHOOK_ALLOW_INSECURE_HTTP,
    });
  }

  onApplicationBootstrap(): void {
    void this.runOnce();
    this.schedule.every(this.config.WEBHOOK_DELIVERY_INTERVAL_SECONDS * 1000, () => this.runOnce());
    this.schedule.every(PURGE_INTERVAL_MS, () => this.purge());
  }

  /** Stops the timers and waits for runs in flight, before connections close. */
  beforeApplicationShutdown(): Promise<void> {
    return this.schedule.stop();
  }

  /** Returns null when a previous run is still in progress, the run failed or the job stopped. */
  runOnce(now: Date = new Date()): Promise<{ events: number; delivered: number } | null> {
    return this.schedule.run(() => this.deliverOnce(now));
  }

  private async deliverOnce(now: Date): Promise<{ events: number; delivered: number } | null> {
    if (this.running) {
      return null;
    }
    this.running = true;
    try {
      const fanned = await fanOutWebhookEvents(this.dataSource, now);
      const run = await deliverDueWebhooks(this.dataSource, now, this.send);
      if (fanned.events > 0 || run.attempted > 0 || run.failed > 0) {
        this.logger.log(
          `Webhooks events=${fanned.events} queued=${fanned.deliveries} attempted=${run.attempted} ` +
            `delivered=${run.delivered} retrying=${run.retrying} failed=${run.failed}`,
        );
      }
      return { events: fanned.events, delivered: run.delivered };
    } catch (error) {
      this.logger.error(`Webhook run failed: ${errorLabel(error)}`);
      return null;
    } finally {
      this.running = false;
    }
  }

  async purge(now: Date = new Date()): Promise<void> {
    await this.schedule.run(() => this.purgeOnce(now));
  }

  private async purgeOnce(now: Date): Promise<void> {
    try {
      const removed = await purgeWebhookHistory(
        this.dataSource,
        now,
        this.config.WEBHOOK_DELIVERY_RETENTION_DAYS,
      );
      if (removed.deliveries > 0 || removed.outbox > 0) {
        this.logger.log(
          `Webhook retention removed ${removed.deliveries} deliveries and ${removed.outbox} outbox rows`,
        );
      }
    } catch (error) {
      this.logger.error(`Webhook retention failed: ${errorLabel(error)}`);
    }
  }
}
