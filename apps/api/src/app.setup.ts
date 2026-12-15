import type { INestApplication } from '@nestjs/common';
import { RequestMethod } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { ApiEnv } from './config/env';
import { requestIdMiddleware } from './common/request-id.middleware';

/** Shared HTTP configuration for the server and for HTTP-level tests. */
export function configureApp(app: INestApplication, env: Pick<ApiEnv, 'CORS_ORIGINS'>): void {
  const express = app as NestExpressApplication;
  express.disable('x-powered-by');
  express.use(requestIdMiddleware);
  express.useBodyParser('json', { limit: '64kb' });
  app.setGlobalPrefix('v1', {
    exclude: [
      { path: 'healthz', method: RequestMethod.GET },
      { path: 'readyz', method: RequestMethod.GET },
    ],
  });
  app.enableCors({
    origin: env.CORS_ORIGINS.length > 0 ? env.CORS_ORIGINS : false,
    exposedHeaders: ['X-Request-Id'],
  });
}
