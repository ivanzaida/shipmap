import { EnvironmentValidationError, parseApiEnv } from './env';

function validEnv(): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: '3000',
    DATABASE_URL: 'postgresql://shipmap:password@localhost:5432/shipmap',
    REDIS_URL: 'redis://localhost:6379',
    S3_ENDPOINT: 'http://localhost:4566',
    S3_REGION: 'us-east-1',
    S3_BUCKET: 'shipmap',
    S3_ACCESS_KEY_ID: 'shipmap',
    S3_SECRET_ACCESS_KEY: 'not-a-real-secret',
    S3_FORCE_PATH_STYLE: 'true',
    CORS_ORIGINS: 'http://localhost:5173',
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

  it('rejects an out-of-range port', () => {
    expect(() => parseApiEnv({ ...validEnv(), PORT: '70000' })).toThrow(EnvironmentValidationError);
  });
});
