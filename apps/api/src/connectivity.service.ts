import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import type { S3Client } from '@aws-sdk/client-s3';
import type Redis from 'ioredis';
import type { DataSource } from 'typeorm';
import { DATA_SOURCE, REDIS, S3_CLIENT } from './providers';

@Injectable()
export class ConnectivityService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(ConnectivityService.name);

  constructor(
    @Inject(DATA_SOURCE) private readonly dataSource: DataSource,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(S3_CLIENT) private readonly s3Client: S3Client,
  ) {}

  async onModuleInit(): Promise<void> {
    try {
      await this.dataSource.initialize();
      await this.redis.connect();
    } catch (error) {
      await this.closeConnections();
      throw error;
    }
    this.logger.log('Database and Redis connections established');
  }

  async onApplicationShutdown(): Promise<void> {
    await this.closeConnections();
    this.logger.log('Database and Redis connections closed');
  }

  private async closeConnections(): Promise<void> {
    try {
      if (this.redis.status !== 'end') {
        await this.redis.quit();
      }
    } catch {
      this.redis.disconnect();
    }

    if (this.dataSource.isInitialized) {
      await this.dataSource.destroy();
    }
    this.s3Client.destroy();
  }
}
