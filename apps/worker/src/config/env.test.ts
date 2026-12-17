import { EnvironmentValidationError, parseWorkerEnv } from './env';

function validEnv(): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://shipmap:password@localhost:5432/shipmap',
    REDIS_URL: 'redis://localhost:6379',
  };
}

describe('parseWorkerEnv', () => {
  it('parses a valid environment', () => {
    expect(parseWorkerEnv(validEnv())).toEqual({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://shipmap:password@localhost:5432/shipmap',
      REDIS_URL: 'redis://localhost:6379',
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
    });
  });

  it('rejects a missing database URL', () => {
    const source = validEnv();
    delete source.DATABASE_URL;

    expect(() => parseWorkerEnv(source)).toThrow(EnvironmentValidationError);
  });

  it('rejects an invalid Redis URL', () => {
    expect(() => parseWorkerEnv({ ...validEnv(), REDIS_URL: 'not-a-url' })).toThrow(
      EnvironmentValidationError,
    );
  });
});
