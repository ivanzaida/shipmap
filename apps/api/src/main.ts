import 'reflect-metadata';
import { Logger, RequestMethod } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { parseApiEnv } from './config/env';
import { loadRootDotenv } from './config/load-env';

async function bootstrap(): Promise<void> {
  loadRootDotenv();
  const env = parseApiEnv(process.env);

  const app = await NestFactory.create(AppModule);
  app.setGlobalPrefix('v1', {
    exclude: [
      { path: 'healthz', method: RequestMethod.GET },
      { path: 'readyz', method: RequestMethod.GET },
    ],
  });
  app.enableCors({
    origin: env.CORS_ORIGINS.length > 0 ? env.CORS_ORIGINS : false,
  });
  app.enableShutdownHooks();

  await app.listen(env.PORT, env.HOST);
  Logger.log(`Shipmap API listening on http://${env.HOST}:${env.PORT}`, 'Bootstrap');
}

bootstrap().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Failed to start Shipmap API: ${message}`);
  process.exitCode = 1;
});
