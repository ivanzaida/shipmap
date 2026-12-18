import 'reflect-metadata';
import { execFile, spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { INestApplicationContext, LoggerService } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { createAppDataSource, type SchedulerRun } from '@shipmap/database';
import type Redis from 'ioredis';
import type { DataSource } from 'typeorm';
import { ArtifactVerificationJob } from './artifact-verification.job';
import { DATA_SOURCE, REDIS } from './providers';
import { RetentionJob } from './retention.job';
import { RolloutSchedulerJob } from './rollout-scheduler.job';
import { TcpProxy, viaProxy } from './test-support/tcp-proxy';
import { WebhookDeliveryJob } from './webhook-delivery.job';
import { WorkerModule } from './worker.module';

/**
 * The worker's connection lifecycle against real PostgreSQL and Redis. Each
 * outage goes through a TcpProxy, so the shared servers keep running.
 */
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? '';
const TEST_REDIS_URL = process.env.TEST_REDIS_URL ?? '';
/** Artifact storage (ADR 0015); the worker does not contact it at startup, so placeholders do without it. */
const TEST_S3 = {
  endpoint: process.env.TEST_S3_ENDPOINT || 'http://127.0.0.1:9000',
  bucket: process.env.TEST_S3_BUCKET || 'shipmap-test',
  accessKeyId: process.env.TEST_S3_ACCESS_KEY_ID || 'unused',
  secretAccessKey: process.env.TEST_S3_SECRET_ACCESS_KEY || 'unused',
};
const describeWorker = TEST_DATABASE_URL && TEST_REDIS_URL ? describe : describe.skip;

const workerRoot = resolve(__dirname, '..');
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

async function waitFor(condition: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${what}`);
    }
    await sleep(25);
  }
}

/** A job's next run of its own; the one started at bootstrap may still be going (runs never overlap). */
async function nextRun<T>(runOnce: () => Promise<T | null>): Promise<T | null> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const result = await runOnce();
    if (result !== null || Date.now() > deadline) {
      return result;
    }
    await sleep(50);
  }
}

/** Secrets that must never reach a log line: the URL passwords. */
function secretsOf(...urls: string[]): string[] {
  return urls.map((url) => decodeURIComponent(new URL(url).password)).filter((p) => p.length >= 4);
}

interface LogLine {
  level: string;
  text: string;
}

class CapturingLogger implements LoggerService {
  readonly lines: LogLine[] = [];
  log(message: unknown, ...rest: unknown[]): void {
    this.push('log', message, rest);
  }
  error(message: unknown, ...rest: unknown[]): void {
    this.push('error', message, rest);
  }
  warn(message: unknown, ...rest: unknown[]): void {
    this.push('warn', message, rest);
  }
  debug(message: unknown, ...rest: unknown[]): void {
    this.push('debug', message, rest);
  }
  verbose(message: unknown, ...rest: unknown[]): void {
    this.push('verbose', message, rest);
  }
  count(level: string, fragment: string): number {
    return this.lines.filter((line) => line.level === level && line.text.includes(fragment)).length;
  }
  private push(level: string, message: unknown, rest: unknown[]): void {
    this.lines.push({ level, text: [message, ...rest].map(String).join(' ') });
  }
}

/** Worker settings come from process.env (WORKER_CONFIG); each test sets its own. */
const WORKER_KEYS = [
  'NODE_ENV',
  'DATABASE_URL',
  'REDIS_URL',
  'SMTP_URL',
  'MAIL_FROM',
  'PUBLIC_URL',
  'SCHEDULER_INTERVAL_SECONDS',
  'WEBHOOK_DELIVERY_INTERVAL_SECONDS',
  'ALERTS_INTERVAL_SECONDS',
  'S3_ENDPOINT',
  'S3_BUCKET',
  'S3_ACCESS_KEY_ID',
  'S3_SECRET_ACCESS_KEY',
  'S3_FORCE_PATH_STYLE',
] as const;

function workerEnv(databaseUrl: string, redisUrl: string): Record<string, string> {
  return {
    NODE_ENV: 'test',
    DATABASE_URL: databaseUrl,
    REDIS_URL: redisUrl,
    // Email off, whatever the developer's .env says.
    SMTP_URL: '',
    MAIL_FROM: '',
    PUBLIC_URL: '',
    SCHEDULER_INTERVAL_SECONDS: '5',
    WEBHOOK_DELIVERY_INTERVAL_SECONDS: '1',
    ALERTS_INTERVAL_SECONDS: '1',
    S3_ENDPOINT: TEST_S3.endpoint,
    S3_BUCKET: TEST_S3.bucket,
    S3_ACCESS_KEY_ID: TEST_S3.accessKeyId,
    S3_SECRET_ACCESS_KEY: TEST_S3.secretAccessKey,
    S3_FORCE_PATH_STYLE: 'true',
  };
}

describeWorker('worker connection lifecycle (PostgreSQL, Redis)', () => {
  const saved = new Map<string, string | undefined>();
  const databaseHost = new URL(TEST_DATABASE_URL);
  const redisHost = new URL(TEST_REDIS_URL);
  const secrets = [
    ...secretsOf(TEST_DATABASE_URL, TEST_REDIS_URL),
    ...(TEST_S3.secretAccessKey.length >= 8 ? [TEST_S3.secretAccessKey] : []),
  ];
  let consoleError: jest.SpyInstance;

  async function startWorker(
    databaseUrl: string,
    redisUrl: string,
  ): Promise<{ app: INestApplicationContext; logger: CapturingLogger }> {
    for (const [key, value] of Object.entries(workerEnv(databaseUrl, redisUrl))) {
      process.env[key] = value;
    }
    const logger = new CapturingLogger();
    const app = await NestFactory.createApplicationContext(WorkerModule, {
      logger,
      abortOnError: false,
    });
    return { app, logger };
  }

  function expectNoSecrets(logger: CapturingLogger): void {
    const all = logger.lines.map((line) => line.text).join('\n');
    for (const secret of secrets) {
      expect(all).not.toContain(secret);
    }
  }

  beforeAll(async () => {
    for (const key of WORKER_KEYS) {
      saved.set(key, process.env[key]);
    }
    const dataSource = createAppDataSource(TEST_DATABASE_URL);
    await dataSource.initialize();
    try {
      await dataSource.runMigrations();
    } finally {
      await dataSource.destroy();
    }
  });

  beforeEach(() => {
    consoleError = jest.spyOn(console, 'error');
  });

  afterEach(() => {
    const ioredisNoise = consoleError.mock.calls.filter((call) =>
      String(call[0]).includes('[ioredis]'),
    );
    expect(ioredisNoise).toEqual([]);
    consoleError.mockRestore();
  });

  afterAll(() => {
    for (const [key, value] of saved) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it('starts against real PostgreSQL and Redis, runs its jobs and closes everything', async () => {
    const { app, logger } = await startWorker(TEST_DATABASE_URL, TEST_REDIS_URL);
    const dataSource = app.get<DataSource>(DATA_SOURCE);
    const redis = app.get<Redis>(REDIS);
    try {
      expect(logger.count('log', 'Connected to PostgreSQL and Redis')).toBe(1);
      expect(dataSource.isInitialized).toBe(true);
      expect(redis.status).toBe('ready');
      await expect(nextRun(() => app.get(RolloutSchedulerJob).runOnce())).resolves.toMatchObject({
        evaluated: expect.any(Number),
      });
      await expect(nextRun(() => app.get(RetentionJob).runOnce())).resolves.not.toBeNull();
      await expect(
        nextRun(() => app.get(ArtifactVerificationJob).runOnce()),
      ).resolves.not.toBeNull();
    } finally {
      await app.close();
    }
    expect(dataSource.isInitialized).toBe(false);
    expect(redis.status).toBe('end');
    expect(logger.count('log', 'Worker connections closed')).toBe(1);
    expect(logger.count('error', '')).toBe(0);
    expectNoSecrets(logger);
  }, 30_000);

  it('logs a Redis outage once, keeps running its jobs and reconnects', async () => {
    const proxy = new TcpProxy(redisHost.hostname, Number(redisHost.port || 6379));
    await proxy.start();
    const { app, logger } = await startWorker(TEST_DATABASE_URL, viaProxy(TEST_REDIS_URL, proxy));
    const redis = app.get<Redis>(REDIS);
    try {
      await proxy.stop();
      await waitFor(() => logger.count('warn', 'Redis connection lost') > 0, 10_000, 'outage');
      // Let ioredis fail several reconnect attempts (50, 100, 150 ms ...).
      await sleep(1500);
      expect(redis.status).not.toBe('ready');
      expect(logger.count('warn', 'Redis connection lost')).toBe(1);
      expect(
        logger.lines.find((line) => line.text.includes('Redis connection lost'))?.text,
      ).toMatch(/ECONNREFUSED|ECONNRESET/);
      // No job depends on Redis: PostgreSQL work goes on.
      await expect(nextRun(() => app.get(RolloutSchedulerJob).runOnce())).resolves.not.toBeNull();

      await proxy.start();
      await waitFor(() => redis.status === 'ready', 10_000, 'Redis to reconnect');
      expect(logger.count('log', 'Redis connection restored')).toBe(1);
      await expect(redis.ping()).resolves.toBe('PONG');
    } finally {
      await app.close();
      await proxy.stop();
    }
    expect(redis.status).toBe('end');
    expectNoSecrets(logger);
  }, 30_000);

  it('closes promptly while Redis is down', async () => {
    const proxy = new TcpProxy(redisHost.hostname, Number(redisHost.port || 6379));
    await proxy.start();
    const { app, logger } = await startWorker(TEST_DATABASE_URL, viaProxy(TEST_REDIS_URL, proxy));
    const redis = app.get<Redis>(REDIS);
    await proxy.stop();
    await waitFor(() => redis.status === 'reconnecting', 10_000, 'Redis to be reconnecting');
    const started = Date.now();
    await app.close();
    expect(Date.now() - started).toBeLessThan(5000);
    expect(app.get<DataSource>(DATA_SOURCE).isInitialized).toBe(false);
    // The pending reconnect was cancelled: Redis coming back changes nothing.
    await proxy.start();
    await sleep(2500);
    expect(redis.status).not.toBe('ready');
    expect(logger.count('log', 'Redis connection restored')).toBe(0);
    await proxy.stop();
    expectNoSecrets(logger);
  }, 30_000);

  it('fails job runs clearly during a database outage and recovers afterwards', async () => {
    const proxy = new TcpProxy(databaseHost.hostname, Number(databaseHost.port || 5432));
    await proxy.start();
    const { app, logger } = await startWorker(viaProxy(TEST_DATABASE_URL, proxy), TEST_REDIS_URL);
    const scheduler = app.get(RolloutSchedulerJob);
    const dataSource = app.get<DataSource>(DATA_SOURCE);
    try {
      await expect(nextRun(() => scheduler.runOnce())).resolves.not.toBeNull();

      await proxy.stop();
      await expect(scheduler.runOnce()).resolves.toBeNull();
      const failure = logger.lines.find((line) => line.text.includes('Rollout evaluation failed'));
      expect(failure?.level).toBe('error');
      expect(failure?.text).toMatch(/ECONNREFUSED|ECONNRESET|terminated/i);

      await proxy.start();
      // The pool replaces its dead clients: the next run succeeds.
      await expect(nextRun(() => scheduler.runOnce())).resolves.not.toBeNull();
      await expect(dataSource.query('SELECT 1 AS ok')).resolves.toEqual([{ ok: 1 }]);
    } finally {
      await app.close();
      await proxy.stop();
    }
    expect(dataSource.isInitialized).toBe(false);
    expectNoSecrets(logger);
  }, 30_000);

  it('waits for a run in flight before closing connections, then stops its timers', async () => {
    const { app, logger } = await startWorker(TEST_DATABASE_URL, TEST_REDIS_URL);
    const scheduler = app.get(RolloutSchedulerJob);
    const webhooks = app.get(WebhookDeliveryJob);
    const dataSource = app.get<DataSource>(DATA_SOURCE);
    await nextRun(() => scheduler.runOnce());
    let release: () => void = () => undefined;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    scheduler.schedule = async (ds): Promise<SchedulerRun> => {
      await gate;
      await ds.query('SELECT 1');
      return { evaluated: 0, started: 0, advanced: 0, completed: 0, held: 0, paused: 0 };
    };

    const run = scheduler.runOnce();
    let closed = false;
    const closing = app.close().then(() => {
      closed = true;
    });
    await sleep(300);
    expect(closed).toBe(false);
    expect(dataSource.isInitialized).toBe(true);

    release();
    await closing;
    await expect(run).resolves.toMatchObject({ evaluated: 0 });
    expect(dataSource.isInitialized).toBe(false);
    expect(logger.count('error', '')).toBe(0);

    // The 1 s webhook timer is gone and stopped jobs refuse new runs.
    const tick = jest.spyOn(webhooks, 'runOnce');
    await sleep(1500);
    expect(tick).not.toHaveBeenCalled();
    await expect(scheduler.runOnce()).resolves.toBeNull();
  }, 30_000);

  it('refuses to start promptly when Redis is unreachable', async () => {
    const proxy = new TcpProxy(redisHost.hostname, Number(redisHost.port || 6379));
    await proxy.start();
    await proxy.stop();
    const logger = new CapturingLogger();
    for (const [key, value] of Object.entries(
      workerEnv(TEST_DATABASE_URL, viaProxy(TEST_REDIS_URL, proxy)),
    )) {
      process.env[key] = value;
    }
    const started = Date.now();
    await expect(
      NestFactory.createApplicationContext(WorkerModule, { logger, abortOnError: false }),
    ).rejects.toThrow(/ECONNREFUSED|connect/i);
    expect(Date.now() - started).toBeLessThan(10_000);
    expectNoSecrets(logger);
  }, 30_000);

  describe('as a process', () => {
    const mainJs = join(workerRoot, 'dist', 'main.js');
    const run = promisify(execFile);

    beforeAll(async () => {
      // Compile the worker as `npm run build` does; the suite may run before it.
      await run(
        process.execPath,
        [require.resolve('typescript/bin/tsc'), '-p', 'tsconfig.build.json'],
        {
          cwd: workerRoot,
          timeout: 120_000,
        },
      );
    }, 150_000);

    function spawnWorker(databaseUrl: string, redisUrl: string) {
      const env = { ...process.env, ...workerEnv(databaseUrl, redisUrl), NO_COLOR: '1' };
      // Windows has no SIGTERM to send another process: there the child raises
      // it on itself when told to over stdin, which runs the same Nest handler.
      const args =
        process.platform === 'win32'
          ? [
              '-e',
              `process.stdin.once('data', () => process.emit('SIGTERM', 'SIGTERM')).unref(); require(${JSON.stringify(mainJs)});`,
            ]
          : [mainJs];
      const child = spawn(process.execPath, args, { env, windowsHide: true });
      let output = '';
      child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
      child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) =>
        child.on('exit', (code, signal) => done({ code, signal })),
      );
      return { child, exited, output: () => output };
    }

    it('shuts down on SIGTERM: closes connections and exits promptly', async () => {
      const worker = spawnWorker(TEST_DATABASE_URL, TEST_REDIS_URL);
      try {
        await waitFor(() => worker.output().includes('Shipmap worker started'), 20_000, 'start');
        const signalled = Date.now();
        if (process.platform === 'win32') {
          worker.child.stdin.write('term\n');
        } else {
          worker.child.kill('SIGTERM');
        }
        const exit = await worker.exited;
        expect(Date.now() - signalled).toBeLessThan(10_000);
        expect(worker.output()).toContain('Worker connections closed');
        if (process.platform !== 'win32') {
          // Nest re-raises the signal once its shutdown hooks are done.
          expect(exit.signal).toBe('SIGTERM');
        }
        expect(worker.output()).not.toContain('[ioredis]');
        for (const secret of secrets) {
          expect(worker.output()).not.toContain(secret);
        }
      } finally {
        worker.child.kill('SIGKILL');
      }
    }, 60_000);

    it('exits with code 1 and a clear message when PostgreSQL is unreachable', async () => {
      const proxy = new TcpProxy(databaseHost.hostname, Number(databaseHost.port || 5432));
      await proxy.start();
      await proxy.stop();
      const worker = spawnWorker(viaProxy(TEST_DATABASE_URL, proxy), TEST_REDIS_URL);
      try {
        const exit = await worker.exited;
        expect(exit.code).toBe(1);
        expect(worker.output()).toContain('Failed to start Shipmap worker');
        for (const secret of secrets) {
          expect(worker.output()).not.toContain(secret);
        }
      } finally {
        worker.child.kill('SIGKILL');
      }
    }, 60_000);
  });
});
