import {
  Inject,
  Injectable,
  Logger,
  type BeforeApplicationShutdown,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { deliverDueEmails, purgeEmailHistory, type MailSender } from '@shipmap/database';
import type { DataSource } from 'typeorm';
import type { WorkerEnv } from './config/env';
import { errorLabel } from './error-label';
import { JobSchedule } from './job-schedule';
import { createMailSender } from './mail-sender';
import { DATA_SOURCE, WORKER_CONFIG } from './providers';

const PURGE_INTERVAL_MS = 60 * 60_000;

/**
 * Sends queued email every EMAIL_DELIVERY_INTERVAL_SECONDS (ADR 0012) and
 * prunes old metadata hourly. Off when SMTP_URL or MAIL_FROM is unset (the
 * API queues only when its own email settings are complete). Message bodies,
 * links and recipients are never logged.
 */
@Injectable()
export class EmailDeliveryJob implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(EmailDeliveryJob.name);
  private readonly schedule = new JobSchedule();
  private running = false;
  send: MailSender | null;

  constructor(
    @Inject(DATA_SOURCE) private readonly dataSource: DataSource,
    @Inject(WORKER_CONFIG) private readonly config: WorkerEnv,
  ) {
    this.send =
      config.SMTP_URL && config.MAIL_FROM
        ? createMailSender({
            smtpUrl: config.SMTP_URL,
            from: config.MAIL_FROM,
            allowInsecure: config.SMTP_ALLOW_INSECURE,
          })
        : null;
  }

  onApplicationBootstrap(): void {
    if (!this.send) {
      this.logger.log('Email is off: SMTP_URL or MAIL_FROM is not set');
      return;
    }
    void this.runOnce();
    this.schedule.every(this.config.EMAIL_DELIVERY_INTERVAL_SECONDS * 1000, () => this.runOnce());
    this.schedule.every(PURGE_INTERVAL_MS, () => this.purge());
  }

  /** Stops the timers and waits for runs in flight, before connections close. */
  beforeApplicationShutdown(): Promise<void> {
    return this.schedule.stop();
  }

  /** Returns null when email is off, a previous run is still in progress, the run failed or the job stopped. */
  runOnce(now: Date = new Date()): Promise<{ sent: number } | null> {
    return this.schedule.run(() => this.deliverOnce(now));
  }

  private async deliverOnce(now: Date): Promise<{ sent: number } | null> {
    if (this.running || !this.send) {
      return null;
    }
    this.running = true;
    try {
      const run = await deliverDueEmails(this.dataSource, now, this.send);
      if (run.attempted > 0) {
        this.logger.log(
          `Email attempted=${run.attempted} sent=${run.sent} retrying=${run.retrying} failed=${run.failed}`,
        );
      }
      return { sent: run.sent };
    } catch (error) {
      this.logger.error(`Email run failed: ${errorLabel(error)}`);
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
      const removed = await purgeEmailHistory(
        this.dataSource,
        now,
        this.config.EMAIL_RETENTION_DAYS,
      );
      if (removed > 0) {
        this.logger.log(`Email retention removed ${removed} messages`);
      }
    } catch (error) {
      this.logger.error(`Email retention failed: ${errorLabel(error)}`);
    }
  }
}
