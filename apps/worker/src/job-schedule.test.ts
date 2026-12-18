import Redis from 'ioredis';
import { errorLabel } from './error-label';
import { JobSchedule } from './job-schedule';
import { watchRedisConnection } from './redis-connection';

describe('JobSchedule', () => {
  it('waits for runs in flight on stop and refuses new ones', async () => {
    const schedule = new JobSchedule();
    let release: () => void = () => undefined;
    const run = schedule.run(
      () =>
        new Promise<string>((done) => {
          release = () => done('finished');
        }),
    );
    let stopped = false;
    const stopping = schedule.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);

    release();
    await stopping;
    await expect(run).resolves.toBe('finished');
    const task = jest.fn(async () => 'never');
    await expect(schedule.run(task)).resolves.toBeNull();
    expect(task).not.toHaveBeenCalled();
  });

  it('stops even when a run fails', async () => {
    const schedule = new JobSchedule();
    const run = schedule.run(() => Promise.reject(new Error('boom')));
    await expect(schedule.stop()).resolves.toBeUndefined();
    await expect(run).rejects.toThrow('boom');
  });

  it('clears its timers on stop', async () => {
    jest.useFakeTimers();
    try {
      const schedule = new JobSchedule();
      const task = jest.fn(async () => undefined);
      schedule.every(1000, task);
      jest.advanceTimersByTime(2500);
      expect(task).toHaveBeenCalledTimes(2);
      await schedule.stop();
      jest.advanceTimersByTime(5000);
      expect(task).toHaveBeenCalledTimes(2);
      schedule.every(1000, task);
      jest.advanceTimersByTime(5000);
      expect(task).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('errorLabel', () => {
  it('gives the name and code, never the message', () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:6379 secret'), {
      code: 'ECONNREFUSED',
    });
    expect(errorLabel(refused)).toBe('Error ECONNREFUSED');
    expect(errorLabel(new TypeError('postgres://user:pw@db'))).toBe('TypeError');
    expect(errorLabel({ name: 'QueryFailedError', code: '57P01' })).toBe('QueryFailedError 57P01');
    expect(errorLabel('text')).toBe('unknown');
    expect(errorLabel(null)).toBe('unknown');
  });
});

describe('watchRedisConnection', () => {
  it('logs one warning per outage and one line when it is back', () => {
    const redis = new Redis('redis://:hunter22@127.0.0.1:6379', { lazyConnect: true });
    const logger = { log: jest.fn(), warn: jest.fn() };
    watchRedisConnection(redis, logger);
    const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });

    redis.emit('ready');
    expect(logger.log).not.toHaveBeenCalled();
    redis.emit('error', refused);
    redis.emit('error', refused);
    redis.emit('error', refused);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      'Redis connection lost: Error ECONNREFUSED; reconnecting',
    );
    redis.emit('ready');
    expect(logger.log).toHaveBeenCalledWith('Redis connection restored');
    redis.emit('error', refused);
    expect(logger.warn).toHaveBeenCalledTimes(2);
    const logged = [...logger.warn.mock.calls, ...logger.log.mock.calls].flat().join(' ');
    expect(logged).not.toContain('hunter22');
    redis.disconnect();
  });
});
