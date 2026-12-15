import type { DependencyChecks } from './health.types';
import { HealthService } from './health.service';

function healthyChecks(overrides: Partial<DependencyChecks> = {}): DependencyChecks {
  return {
    database: async () => undefined,
    redis: async () => undefined,
    storage: async () => undefined,
    ...overrides,
  };
}

describe('HealthService', () => {
  it('reports liveness', () => {
    const service = new HealthService(healthyChecks());
    expect(service.live()).toEqual({ status: 'ok' });
  });

  it('reports readiness when every dependency responds', async () => {
    const service = new HealthService(healthyChecks());
    await expect(service.ready()).resolves.toEqual({
      status: 'ok',
      checks: { database: 'ok', redis: 'ok', storage: 'ok' },
    });
  });

  it('reports the failing dependency and keeps checking the rest', async () => {
    const redisCheck = jest.fn(async () => {
      throw new Error('redis down');
    });
    const storageCheck = jest.fn(async () => undefined);
    const service = new HealthService(healthyChecks({ redis: redisCheck, storage: storageCheck }));

    await expect(service.ready()).resolves.toEqual({
      status: 'error',
      checks: { database: 'ok', redis: 'error', storage: 'ok' },
    });
    expect(storageCheck).toHaveBeenCalledTimes(1);
  });
});
