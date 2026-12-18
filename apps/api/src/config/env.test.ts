import { emailEnabled, EnvironmentValidationError, parseApiEnv } from './env';

function validEnv(): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: '3000',
    DATABASE_URL: 'postgresql://shipmap:password@localhost:5432/shipmap',
    REDIS_URL: 'redis://localhost:6379',
    S3_ENDPOINT: 'http://localhost:9000',
    S3_REGION: 'us-east-1',
    S3_BUCKET: 'shipmap',
    S3_ACCESS_KEY_ID: 'shipmap',
    S3_SECRET_ACCESS_KEY: 'not-a-real-secret',
    S3_FORCE_PATH_STYLE: 'true',
    CORS_ORIGINS: 'http://localhost:5173',
    JWT_ACCESS_SECRET: 'test-only-access-secret-0123456789abcdef',
  };
}

describe('parseApiEnv', () => {
  it('parses a valid environment', () => {
    const env = parseApiEnv(validEnv());

    expect(env.PORT).toBe(3000);
    expect(env.S3_FORCE_PATH_STYLE).toBe(true);
    expect(env.CORS_ORIGINS).toEqual(['http://localhost:5173']);
  });

  it('applies documented defaults', () => {
    const source = validEnv();
    delete source.NODE_ENV;
    delete source.HOST;
    delete source.PORT;
    delete source.S3_REGION;
    delete source.S3_FORCE_PATH_STYLE;
    delete source.CORS_ORIGINS;

    const env = parseApiEnv(source);

    expect(env.NODE_ENV).toBe('development');
    expect(env.HOST).toBe('0.0.0.0');
    expect(env.PORT).toBe(3000);
    expect(env.S3_REGION).toBe('us-east-1');
    expect(env.S3_FORCE_PATH_STYLE).toBe(true);
    expect(env.CORS_ORIGINS).toEqual(['http://localhost:5173']);
  });

  it('splits a comma-separated CORS origin list', () => {
    const env = parseApiEnv({
      ...validEnv(),
      CORS_ORIGINS: 'http://localhost:5173, https://shipmap.example.com',
    });

    expect(env.CORS_ORIGINS).toEqual(['http://localhost:5173', 'https://shipmap.example.com']);
  });

  it('reports the missing variable name without leaking its value', () => {
    const source = validEnv();
    delete source.S3_SECRET_ACCESS_KEY;

    let thrown: unknown;
    try {
      parseApiEnv(source);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(EnvironmentValidationError);
    const message = thrown instanceof Error ? thrown.message : '';
    expect(message).toContain('S3_SECRET_ACCESS_KEY');
    expect(message).not.toContain('not-a-real-secret');
  });

  it('applies authentication defaults', () => {
    const env = parseApiEnv(validEnv());

    expect(env.ACCESS_TOKEN_TTL_SECONDS).toBe(900);
    expect(env.REFRESH_TOKEN_TTL_SECONDS).toBe(1209600);
    expect(env.SESSION_MAX_AGE_SECONDS).toBe(2592000);
  });

  it('applies artifact upload defaults', () => {
    const env = parseApiEnv(validEnv());

    expect(env.S3_PUBLIC_ENDPOINT).toBeUndefined();
    expect(env.UPLOAD_URL_TTL_SECONDS).toBe(900);
    expect(env.MAX_ARTIFACT_SIZE_BYTES).toBe(4 * 1024 * 1024 * 1024);
    expect(env.DOWNLOAD_URL_TTL_SECONDS).toBe(300);
    expect(env.REGISTRATION_RATE_LIMIT_PER_HOUR).toBe(60);
    expect(env.LAST_SEEN_WRITE_INTERVAL_SECONDS).toBe(300);
    expect(env.UPDATE_REPORT_RATE_LIMIT_PER_HOUR).toBe(120);
    expect(env.UPDATE_REPORT_QUOTA_PER_APPLICATION_PER_DAY).toBe(500_000);
    expect(env.REGISTRATION_QUOTA_PER_APPLICATION_PER_DAY).toBe(50_000);
  });

  it('bounds the per-application registration quota', () => {
    expect(
      parseApiEnv({ ...validEnv(), REGISTRATION_QUOTA_PER_APPLICATION_PER_DAY: '1200' })
        .REGISTRATION_QUOTA_PER_APPLICATION_PER_DAY,
    ).toBe(1200);
    expect(() =>
      parseApiEnv({ ...validEnv(), REGISTRATION_QUOTA_PER_APPLICATION_PER_DAY: '0' }),
    ).toThrow();
  });

  it('leaves email off unless SMTP_URL, MAIL_FROM and PUBLIC_URL are all set', () => {
    const off = parseApiEnv({ ...validEnv(), SMTP_URL: '', MAIL_FROM: 'Shipmap <s@example.test>' });
    expect(off.SMTP_URL).toBeUndefined();
    expect(emailEnabled(off)).toBe(false);

    const on = parseApiEnv({
      ...validEnv(),
      SMTP_URL: 'smtp://user:secret@mail.example.test:587',
      MAIL_FROM: 'Shipmap <s@example.test>',
      PUBLIC_URL: 'https://shipmap.example.test/',
    });
    expect(emailEnabled(on)).toBe(true);
    expect(on.PUBLIC_URL).toBe('https://shipmap.example.test');
  });

  it('rejects an SMTP_URL that is not smtp:// or smtps://', () => {
    expect(() => parseApiEnv({ ...validEnv(), SMTP_URL: 'https://mail.example.test' })).toThrow(
      EnvironmentValidationError,
    );
  });

  it('rejects a short or placeholder JWT secret', () => {
    expect(() => parseApiEnv({ ...validEnv(), JWT_ACCESS_SECRET: 'short' })).toThrow(
      EnvironmentValidationError,
    );
    expect(() =>
      parseApiEnv({
        ...validEnv(),
        JWT_ACCESS_SECRET: 'replace-with-generated-jwt-secret-xxxxxxxx',
      }),
    ).toThrow(EnvironmentValidationError);
  });

  it('rejects an out-of-range port', () => {
    expect(() => parseApiEnv({ ...validEnv(), PORT: '70000' })).toThrow(EnvironmentValidationError);
  });
  it('trusts no proxy unless told, and never every proxy', () => {
    expect(parseApiEnv(validEnv()).TRUST_PROXY).toBe(false);
    expect(parseApiEnv({ ...validEnv(), TRUST_PROXY: '' }).TRUST_PROXY).toBe(false);
    expect(parseApiEnv({ ...validEnv(), TRUST_PROXY: '1' }).TRUST_PROXY).toBe(1);
    expect(
      parseApiEnv({ ...validEnv(), TRUST_PROXY: 'loopback, 10.0.0.0/8, fd00::/8, 192.0.2.7' })
        .TRUST_PROXY,
    ).toEqual(['loopback', '10.0.0.0/8', 'fd00::/8', '192.0.2.7']);
    for (const bad of ['true', '0', '11', '10.0.0.0/33', 'proxy.example', '10.0.0.1/8/1']) {
      expect(() => parseApiEnv({ ...validEnv(), TRUST_PROXY: bad })).toThrow(
        EnvironmentValidationError,
      );
    }
  });
});
