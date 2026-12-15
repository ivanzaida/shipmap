import { RequestMethod, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { HealthController } from './health.controller';
import { HealthService } from './health.service';
import { HEALTH_CHECKS, type DependencyChecks } from './health.types';

describe('Health endpoints', () => {
  let app: INestApplication;
  const checks: DependencyChecks = {
    database: async () => undefined,
    redis: async () => undefined,
    storage: async () => undefined,
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [HealthController],
      providers: [{ provide: HEALTH_CHECKS, useValue: checks }, HealthService],
    }).compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('v1', {
      exclude: [
        { path: 'healthz', method: RequestMethod.GET },
        { path: 'readyz', method: RequestMethod.GET },
      ],
    });
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  afterEach(() => {
    checks.database = async () => undefined;
    checks.redis = async () => undefined;
    checks.storage = async () => undefined;
  });

  it('serves liveness outside the /v1 prefix', async () => {
    const response = await request(app.getHttpServer()).get('/healthz').expect(200);

    expect(response.body).toEqual({ status: 'ok' });
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('serves readiness when every dependency responds', async () => {
    const response = await request(app.getHttpServer()).get('/readyz').expect(200);

    expect(response.body).toEqual({
      status: 'ok',
      checks: { database: 'ok', redis: 'ok', storage: 'ok' },
    });
  });

  it('returns 503 with per-dependency checks when one fails', async () => {
    checks.storage = async () => {
      throw new Error('storage down');
    };

    const response = await request(app.getHttpServer()).get('/readyz').expect(503);

    expect(response.body).toEqual({
      status: 'error',
      checks: { database: 'ok', redis: 'ok', storage: 'error' },
    });
  });
});
