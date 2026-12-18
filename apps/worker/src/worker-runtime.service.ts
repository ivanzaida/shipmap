import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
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
    this.logger.log('Connected to PostgreSQL and Redis');
  }

  async onApplicationShutdown(): Promise<void> {
    await this.closeConnections();
    this.logger.log('Worker connections closed');
  }

  private async closeConnections(): Promise<void> {
    await this.closeRedis();
    if (this.dataSource.isInitialized) {
      await this.dataSource.destroy();
    }
  }

  /** Ends the Redis client: QUIT when connected, otherwise drop the reconnect timer. */
  private async closeRedis(): Promise<void> {
    if (this.redis.status !== 'ready') {
      // Never connected, or reconnecting during an outage: QUIT would open
      // or wait for a connection. disconnect() cancels the pending reconnect.
      this.redis.disconnect();
      return;
    }
    const ended = once(this.redis, 'end').then(
      () => undefined,
      () => undefined,
    );
    try {
      await this.redis.quit();
    } catch {
      this.redis.disconnect();
    }
    // Bounded: a socket that never reports its end must not hang shutdown.
    await Promise.race([ended, delay(2000, undefined, { ref: false })]);
  }
}
