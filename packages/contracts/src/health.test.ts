import { describe, expect, it } from 'vitest';
import { ErrorResponseSchema, LiveHealthSchema, ReadyHealthSchema } from './index';

describe('health contracts', () => {
  it('accepts the liveness payload', () => {
    expect(LiveHealthSchema.parse({ status: 'ok' })).toEqual({ status: 'ok' });
  });

  it('accepts a healthy readiness payload', () => {
    const payload = {
      status: 'ok',
      checks: { database: 'ok', redis: 'ok', storage: 'ok' },
    };
    expect(ReadyHealthSchema.parse(payload)).toEqual(payload);
  });

  it('rejects an unknown dependency state', () => {
    expect(() =>
      ReadyHealthSchema.parse({
        status: 'ok',
        checks: { database: 'degraded', redis: 'ok', storage: 'ok' },
      }),
    ).toThrow();
  });
});

describe('error contract', () => {
  it('accepts the standard error envelope', () => {
    expect(
      ErrorResponseSchema.parse({
        code: 'CONFLICT',
        message: 'Version already exists',
        requestId: 'req-1',
        details: { field: 'version' },
      }),
    ).toBeDefined();
  });

  it('rejects an error envelope without a request id', () => {
    expect(() => ErrorResponseSchema.parse({ code: 'NOT_FOUND', message: 'Missing' })).toThrow();
  });
});
