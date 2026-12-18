import type { INestApplication } from '@nestjs/common';
import { RequestMethod } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { raw } from 'express';
import type { ApiEnv } from './config/env';
import { requestIdMiddleware } from './common/request-id.middleware';

/** Shared HTTP configuration for the server and for HTTP-level tests. */
export function configureApp(
  app: INestApplication,
  env: Pick<ApiEnv, 'CORS_ORIGINS' | 'TRUST_PROXY'>,
): void {
  const express = app as NestExpressApplication;
  express.disable('x-powered-by');
  // Per-IP limits use request.ip; behind a reverse proxy only the proxies
  // named here may set it through X-Forwarded-For.
  express.set('trust proxy', env.TRUST_PROXY);
  express.use(requestIdMiddleware);
  // Incoming webhooks (ADR 0011) keep the raw bytes, whatever the content
  // type, for signature checks; the JSON parser then skips those requests.
  express.use('/v1/hooks/in', raw({ type: () => true, limit: '64kb' }));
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
