import type { LoggerService } from '@nestjs/common';
import Redis from 'ioredis';
import { errorLabel } from './error-label';

/**
 * Logs one warning when the Redis connection is lost and one line when it is
 * back. ioredis keeps reconnecting and emits `error` on every failed attempt;
 * without a listener it prints "[ioredis] Unhandled error event" each time.
 * The URL (and its password) is never logged.
 */
export function watchRedisConnection(
  redis: Redis,
  logger: Pick<LoggerService, 'log' | 'warn'>,
): void {
  let lost = false;
  redis.on('error', (error: Error) => {
    if (lost) {
      return;
    }
    lost = true;
    logger.warn(`Redis connection lost: ${errorLabel(error)}; reconnecting`);
  });
  redis.on('ready', () => {
    if (!lost) {
      return;
    }
    lost = false;
    logger.log('Redis connection restored');
  });
}

export function createRedis(url: string, logger: Pick<LoggerService, 'log' | 'warn'>): Redis {
  const redis = new Redis(url, {
    lazyConnect: true,
    connectTimeout: 3000,
    maxRetriesPerRequest: 1,
  });
  watchRedisConnection(redis, logger);
  return redis;
}
