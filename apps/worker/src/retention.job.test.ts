import type { DataSource } from 'typeorm';
import type { WorkerEnv } from './config/env';
import { RetentionJob } from './retention.job';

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
  TELEMETRY_RAW_RETENTION_DAYS: 30,
  UPDATE_ATTEMPT_RETENTION_DAYS: 120,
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

describe('RetentionJob', () => {
  const dataSource = {} as DataSource;

  it('passes the configured retention windows to the purge', async () => {
    const job = new RetentionJob(dataSource, config);
    const purge = jest
      .fn()
      .mockResolvedValue({ reportsDeleted: 3, attemptsDeleted: 1, offersDeleted: 2 });
    job.purge = purge;
    const now = new Date('2026-12-15T00:00:00Z');
    await expect(job.runOnce(now)).resolves.toEqual({
      reportsDeleted: 3,
      attemptsDeleted: 1,
      offersDeleted: 2,
    });
    expect(purge).toHaveBeenCalledWith(dataSource, { rawReportDays: 30, attemptDays: 120 }, now);
  });

  it('never runs two purges at once and survives failures', async () => {
    const job = new RetentionJob(dataSource, config);
    let release: () => void = () => undefined;
    job.purge = jest.fn(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ reportsDeleted: 0, attemptsDeleted: 0, offersDeleted: 0 });
        }),
    );
    const first = job.runOnce();
    await expect(job.runOnce()).resolves.toBeNull();
    release();
    await first;

    job.purge = jest.fn().mockRejectedValue(new Error('db down'));
    await expect(job.runOnce()).resolves.toBeNull();
  });
});
