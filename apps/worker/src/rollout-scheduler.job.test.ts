import type { DataSource } from 'typeorm';
import type { WorkerEnv } from './config/env';
import { RolloutSchedulerJob } from './rollout-scheduler.job';

const config: WorkerEnv = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://x:y@localhost:5432/z',
  REDIS_URL: 'redis://localhost:6379',
  S3_ENDPOINT: 'http://localhost:9000',
  S3_REGION: 'us-east-1',
  S3_BUCKET: 'shipmap',
  S3_ACCESS_KEY_ID: 'access',
  S3_SECRET_ACCESS_KEY: 'secret',
  S3_FORCE_PATH_STYLE: true,
  ARTIFACT_VERIFICATION_INTERVAL_SECONDS: 2,
  ARTIFACT_VERIFICATION_LEASE_SECONDS: 120,
  ARTIFACT_VERIFICATION_RETRY_SECONDS: 30,
  TELEMETRY_RAW_RETENTION_DAYS: 90,
  UPDATE_ATTEMPT_RETENTION_DAYS: 365,
  RETENTION_INTERVAL_MINUTES: 60,
  SCHEDULER_INTERVAL_SECONDS: 60,
  WEBHOOK_DELIVERY_INTERVAL_SECONDS: 10,
  WEBHOOK_DELIVERY_RETENTION_DAYS: 30,
  WEBHOOK_ALLOW_PRIVATE_TARGETS: false,
  WEBHOOK_ALLOW_INSECURE_HTTP: false,
  SMTP_ALLOW_INSECURE: false,
  EMAIL_DELIVERY_INTERVAL_SECONDS: 10,
  EMAIL_RETENTION_DAYS: 30,
  ALERTS_INTERVAL_SECONDS: 15,
};
const empty = { evaluated: 0, started: 0, advanced: 0, completed: 0, held: 0, paused: 0 };

describe('RolloutSchedulerJob', () => {
  const dataSource = {} as DataSource;

  it('passes the current time to the scheduler', async () => {
    const job = new RolloutSchedulerJob(dataSource, config);
    const schedule = jest.fn().mockResolvedValue({ ...empty, evaluated: 1, advanced: 1 });
    job.schedule = schedule;
    const now = new Date('2026-12-15T00:00:00Z');
    await expect(job.runOnce(now)).resolves.toMatchObject({ advanced: 1 });
    expect(schedule).toHaveBeenCalledWith(dataSource, now);
  });

  it('never overlaps runs and survives failures', async () => {
    const job = new RolloutSchedulerJob(dataSource, config);
    let release: () => void = () => undefined;
    job.schedule = jest.fn(
      () =>
        new Promise((resolve) => {
          release = () => resolve(empty);
        }),
    );
    const first = job.runOnce();
    await expect(job.runOnce()).resolves.toBeNull();
    release();
    await first;
    job.schedule = jest.fn().mockRejectedValue(new Error('db down'));
    await expect(job.runOnce()).resolves.toBeNull();
  });
});
