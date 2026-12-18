import { Logger, Module } from '@nestjs/common';
import { createAppDataSource } from '@shipmap/database';
import { AlertsJob } from './alerts.job';
import { parseWorkerEnv, type WorkerEnv } from './config/env';
import { EmailDeliveryJob } from './email-delivery.job';
import { DATA_SOURCE, REDIS, WORKER_CONFIG } from './providers';
import { createRedis } from './redis-connection';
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
      useFactory: (config: WorkerEnv) => createRedis(config.REDIS_URL, new Logger('Redis')),
      inject: [WORKER_CONFIG],
    },
    WorkerRuntime,
    RetentionJob,
    RolloutSchedulerJob,
    WebhookDeliveryJob,
    EmailDeliveryJob,
    AlertsJob,
  ],
})
export class WorkerModule {}
