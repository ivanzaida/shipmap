import { HeadBucketCommand } from '@aws-sdk/client-s3';
import { Module } from '@nestjs/common';
import { createAppDataSource } from '@shipmap/database';
import Redis from 'ioredis';
import { parseApiEnv } from './config/env';
import { ConnectivityService } from './connectivity.service';
import { HealthController } from './health/health.controller';
import { HealthService } from './health/health.service';
import { HEALTH_CHECKS, type DependencyChecks } from './health/health.types';
import { API_CONFIG, DATA_SOURCE, REDIS, S3_CLIENT } from './providers';
import { createS3Client } from './s3-client';

@Module({
  controllers: [HealthController],
  providers: [
    {
      provide: API_CONFIG,
      useFactory: () => parseApiEnv(process.env),
    },
    {
      provide: DATA_SOURCE,
      useFactory: (config: ReturnType<typeof parseApiEnv>) =>
        createAppDataSource(config.DATABASE_URL),
      inject: [API_CONFIG],
    },
    {
      provide: REDIS,
      useFactory: (config: ReturnType<typeof parseApiEnv>) =>
        new Redis(config.REDIS_URL, {
          lazyConnect: true,
          connectTimeout: 3000,
          maxRetriesPerRequest: 1,
        }),
      inject: [API_CONFIG],
    },
    {
      provide: S3_CLIENT,
      useFactory: (config: ReturnType<typeof parseApiEnv>) => createS3Client(config),
      inject: [API_CONFIG],
    },
    {
      provide: HEALTH_CHECKS,
      useFactory: (
        dataSource: ReturnType<typeof createAppDataSource>,
        redis: Redis,
        s3: ReturnType<typeof createS3Client>,
        config: ReturnType<typeof parseApiEnv>,
      ): DependencyChecks => ({
        database: async () => {
          await dataSource.query('SELECT 1');
        },
        redis: async () => {
          const reply = await redis.ping();
          if (reply !== 'PONG') {
            throw new Error('Unexpected Redis ping response');
          }
        },
        storage: async () => {
          await s3.send(new HeadBucketCommand({ Bucket: config.S3_BUCKET }));
        },
      }),
      inject: [DATA_SOURCE, REDIS, S3_CLIENT, API_CONFIG],
    },
    ConnectivityService,
    HealthService,
  ],
})
export class AppModule {}
