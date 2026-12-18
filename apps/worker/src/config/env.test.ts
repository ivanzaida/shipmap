import { EnvironmentValidationError, alertMail, parseWorkerEnv } from './env';

function validEnv(): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://shipmap:password@localhost:5432/shipmap',
    REDIS_URL: 'redis://localhost:6379',
    S3_ENDPOINT: 'http://localhost:9000',
    S3_BUCKET: 'shipmap',
    S3_ACCESS_KEY_ID: 'access',
    S3_SECRET_ACCESS_KEY: 'secret',
  };
}

describe('parseWorkerEnv', () => {
  it('parses a valid environment', () => {
    expect(parseWorkerEnv(validEnv())).toEqual({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://shipmap:password@localhost:5432/shipmap',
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
    });
  });

  it('sends alerts only with SMTP_URL, MAIL_FROM and PUBLIC_URL all set', () => {
    const mail = {
      SMTP_URL: 'smtps://mail.example.test',
      MAIL_FROM: 'Shipmap <shipmap@example.test>',
    };
    expect(alertMail(parseWorkerEnv({ ...validEnv(), ...mail }))).toBeNull();
    expect(alertMail(parseWorkerEnv({ ...validEnv(), ...mail, PUBLIC_URL: '' }))).toBeNull();
    expect(
      alertMail(
        parseWorkerEnv({ ...validEnv(), ...mail, PUBLIC_URL: 'https://shipmap.example.test/' }),
      ),
    ).toEqual({ publicUrl: 'https://shipmap.example.test' });
    expect(() => parseWorkerEnv({ ...validEnv(), PUBLIC_URL: 'ftp://example.test' })).toThrow(
      EnvironmentValidationError,
    );
  });

  it('rejects a missing database URL', () => {
    const source = validEnv();
    delete source.DATABASE_URL;

    expect(() => parseWorkerEnv(source)).toThrow(EnvironmentValidationError);
  });

  it('requires the artifact bucket, which verification reads (ADR 0015)', () => {
    const source = validEnv();
    delete source.S3_BUCKET;

    expect(() => parseWorkerEnv(source)).toThrow(EnvironmentValidationError);
    expect(() =>
      parseWorkerEnv({ ...validEnv(), ARTIFACT_VERIFICATION_LEASE_SECONDS: '5' }),
    ).toThrow(EnvironmentValidationError);
  });

  it('rejects an invalid Redis URL', () => {
    expect(() => parseWorkerEnv({ ...validEnv(), REDIS_URL: 'not-a-url' })).toThrow(
      EnvironmentValidationError,
    );
  });
});
