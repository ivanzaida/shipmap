import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import type Redis from 'ioredis';
import type { DataSource } from 'typeorm';
import { DATA_SOURCE, REDIS } from './providers';

@Injectable()
export class WorkerRuntime implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(WorkerRuntime.name);

  constructor(
    @Inject(DATA_SOURCE) private readonly dataSource: DataSource,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  async onModuleInit(): Promise<void> {
    try {
      await this.dataSource.initialize();
      await this.redis.connect();
      await this.dataSource.query('SELECT 1');
      const pong = await this.redis.ping();
      if (pong !== 'PONG') {
        throw new Error('Unexpected Redis ping response');
      }
    } catch (error) {
      await this.closeConnections();
      throw error;
    }
    this.logger.log('Connected to PostgreSQL and Redis; no job processors are registered in M0');
  }

  async onApplicationShutdown(): Promise<void> {
    await this.closeConnections();
    this.logger.log('Worker connections closed');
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
  }
}
