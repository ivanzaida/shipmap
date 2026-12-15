import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { parseWorkerEnv } from './config/env';
import { loadRootDotenv } from './config/load-env';
import { WorkerModule } from './worker.module';

async function bootstrap(): Promise<void> {
  loadRootDotenv();
  parseWorkerEnv(process.env);

  const app = await NestFactory.createApplicationContext(WorkerModule);
  app.enableShutdownHooks();
  Logger.log('Shipmap worker started', 'Bootstrap');
}

bootstrap().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Failed to start Shipmap worker: ${message}`);
  process.exitCode = 1;
});
