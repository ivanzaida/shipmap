import { Module } from '@nestjs/common';
import { createAppDataSource } from '@shipmap/database';
import Redis from 'ioredis';
import { AlertsJob } from './alerts.job';
import { createWorkerS3Client, S3ArtifactObjects } from './artifact-objects';
import { ArtifactVerificationJob } from './artifact-verification.job';
import { parseWorkerEnv, type WorkerEnv } from './config/env';
import { EmailDeliveryJob } from './email-delivery.job';
import { ARTIFACT_OBJECTS, DATA_SOURCE, REDIS, WORKER_CONFIG } from './providers';
import { RetentionJob } from './retention.job';
import { RolloutSchedulerJob } from './rollout-scheduler.job';
import { WebhookDeliveryJob } from './webhook-delivery.job';
import { WorkerRuntime } from './worker-runtime.service';

@Module({
  providers: [
    {
      provide: WORKER_CONFIG,
      useFactory: (): WorkerEnv => parseWorkerEnv(process.env),
    },
    {
      provide: DATA_SOURCE,
      useFactory: (config: WorkerEnv) => createAppDataSource(config.DATABASE_URL),
      inject: [WORKER_CONFIG],
    },
    {
      provide: REDIS,
      useFactory: (config: WorkerEnv) =>
        new Redis(config.REDIS_URL, {
          lazyConnect: true,
          connectTimeout: 3000,
          maxRetriesPerRequest: 1,
        }),
      inject: [WORKER_CONFIG],
    },
    {
      provide: ARTIFACT_OBJECTS,
      useFactory: (config: WorkerEnv) =>
        new S3ArtifactObjects(createWorkerS3Client(config), config.S3_BUCKET),
      inject: [WORKER_CONFIG],
    },
    WorkerRuntime,
    RetentionJob,
    RolloutSchedulerJob,
    WebhookDeliveryJob,
    EmailDeliveryJob,
    AlertsJob,
    ArtifactVerificationJob,
  ],
})
export class WorkerModule {}
