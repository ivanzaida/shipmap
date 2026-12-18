import {
  Inject,
  Injectable,
  Logger,
  type BeforeApplicationShutdown,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import {
  alertExpiringApiKeys,
  alertFailingWebhooks,
  fanOutAlerts,
  recordExpiringHeads,
  type AlertMail,
} from '@shipmap/database';
import type { DataSource } from 'typeorm';
import { alertMail, type WorkerEnv } from './config/env';
import { errorLabel } from './error-label';
import { JobSchedule } from './job-schedule';
import { DATA_SOURCE, WORKER_CONFIG } from './providers';

export interface AlertsRun {
  /** Channel heads newly reported as expiring or expired (ADR 0021). */
  heads: number;
  events: number;
  apiKeys: number;
  webhooks: number;
  emails: number;
}

/**
 * Email alerts (ADR 0012 §4) every ALERTS_INTERVAL_SECONDS: outbox events,
 * expiring channel heads (recorded as outbox events and webhooks, ADR 0021),
 * expiring API keys and webhooks that gave up become queued email for the
 * members who asked for them. It runs with email off too, marking everything
 * handled, so turning email on never sends alerts about the past. Recipients
 * and contents are never logged.
 */
@Injectable()
export class AlertsJob implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(AlertsJob.name);
  private readonly schedule = new JobSchedule();
  private running = false;
  readonly mail: AlertMail | null;

  constructor(
    @Inject(DATA_SOURCE) private readonly dataSource: DataSource,
    @Inject(WORKER_CONFIG) private readonly config: WorkerEnv,
  ) {
    this.mail = alertMail(config);
  }

  onApplicationBootstrap(): void {
    if (!this.mail) {
      this.logger.log('Email alerts are off: SMTP_URL, MAIL_FROM or PUBLIC_URL is not set');
    }
    void this.runOnce();
    this.schedule.every(this.config.ALERTS_INTERVAL_SECONDS * 1000, () => this.runOnce());
  }

  /** Stops the timer and waits for a run in flight, before connections close. */
  beforeApplicationShutdown(): Promise<void> {
    return this.schedule.stop();
  }

  /** Returns null when a previous run is still in progress, the run failed or the job stopped. */
  runOnce(now: Date = new Date()): Promise<AlertsRun | null> {
    return this.schedule.run(() => this.alertOnce(now));
  }

  private async alertOnce(now: Date): Promise<AlertsRun | null> {
    if (this.running) {
      return null;
    }
    this.running = true;
    try {
      // Expiring heads become outbox events first, so this run alerts on them.
      const heads = await recordExpiringHeads(this.dataSource, now);
      const events = await fanOutAlerts(this.dataSource, now, this.mail);
      const apiKeys = await alertExpiringApiKeys(this.dataSource, now, this.mail);
      const webhooks = await alertFailingWebhooks(this.dataSource, now, this.mail);
      const run: AlertsRun = {
        heads,
        events: events.events,
        apiKeys: apiKeys.events,
        webhooks: webhooks.events,
        emails: events.emails + apiKeys.emails + webhooks.emails,
      };
      if (run.emails > 0) {
        this.logger.log(
          `Alerts queued=${run.emails} events=${run.events} apiKeys=${run.apiKeys} webhooks=${run.webhooks}`,
        );
      }
      return run;
    } catch (error) {
      this.logger.error(`Alerts run failed: ${errorLabel(error)}`);
      return null;
    } finally {
      this.running = false;
    }
  }
}
