import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { configureApp } from './app.setup';
import { parseApiEnv } from './config/env';
import { loadRootDotenv } from './config/load-env';

async function bootstrap(): Promise<void> {
  loadRootDotenv();
  const env = parseApiEnv(process.env);

  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bodyParser: false });
  configureApp(app, env);
  app.enableShutdownHooks();

  await app.listen(env.PORT, env.HOST);
  Logger.log(`Shipmap API listening on http://${env.HOST}:${env.PORT}`, 'Bootstrap');
}

bootstrap().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Failed to start Shipmap API: ${message}`);
  process.exitCode = 1;
});
