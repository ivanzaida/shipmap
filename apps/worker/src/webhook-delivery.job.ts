import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import {
  deliverDueWebhooks,
  fanOutWebhookEvents,
  purgeWebhookHistory,
  type WebhookSender,
} from '@shipmap/database';
import type { DataSource } from 'typeorm';
import type { WorkerEnv } from './config/env';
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
export class WebhookDeliveryJob implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(WebhookDeliveryJob.name);
  private timers: NodeJS.Timeout[] = [];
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
    const tick = setInterval(
      () => void this.runOnce(),
      this.config.WEBHOOK_DELIVERY_INTERVAL_SECONDS * 1000,
    );
    const purge = setInterval(() => void this.purge(), PURGE_INTERVAL_MS);
    tick.unref();
    purge.unref();
    this.timers = [tick, purge];
  }

  onApplicationShutdown(): void {
    for (const timer of this.timers) {
      clearInterval(timer);
    }
    this.timers = [];
  }

  async runOnce(now: Date = new Date()): Promise<{ events: number; delivered: number } | null> {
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
      this.logger.error(`Webhook run failed: ${error instanceof Error ? error.name : 'unknown'}`);
      return null;
    } finally {
      this.running = false;
    }
  }

  async purge(now: Date = new Date()): Promise<void> {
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
      this.logger.error(
        `Webhook retention failed: ${error instanceof Error ? error.name : 'unknown'}`,
      );
    }
  }
}
