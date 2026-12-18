import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import {
  createAppDataSource,
  UserEntity,
  verifyDueArtifacts,
  type VerificationRun,
} from '@shipmap/database';
import type { Server } from 'node:http';
import request from 'supertest';
import type { DataSource } from 'typeorm';
import { AppModule } from '../app.module';
import { configureApp } from '../app.setup';
import { PasswordHasher } from '../auth/password-hasher';
import { InMemoryRateLimiter, RATE_LIMITER } from '../auth/rate-limiter';
import type { ApiEnv } from '../config/env';
import { API_CONFIG, CLOCK, DATA_SOURCE, REDIS, type Clock } from '../providers';
import { ARTIFACT_STORAGE, type ArtifactStorage } from '../storage/artifact-storage';

/** Integration suites run only against an explicitly provided scratch database. */
export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? '';

/** S3-compatible endpoint for storage integration tests (e.g. local RustFS). */
export const TEST_S3 = {
  endpoint: process.env.TEST_S3_ENDPOINT ?? '',
  accessKeyId: process.env.TEST_S3_ACCESS_KEY_ID ?? '',
  secretAccessKey: process.env.TEST_S3_SECRET_ACCESS_KEY ?? '',
  bucket: process.env.TEST_S3_BUCKET ?? 'shipmap-test',
  region: process.env.TEST_S3_REGION ?? 'us-east-1',
};

export const PASSWORD = 'correct horse battery staple';

export class TestClock implements Clock {
  private offsetMs = 0;
  now(): Date {
    return new Date(Date.now() + this.offsetMs);
  }
  advance(ms: number): void {
    this.offsetMs += ms;
  }
  reset(): void {
    this.offsetMs = 0;
  }
}

export function testConfig(overrides: Partial<ApiEnv> = {}): ApiEnv {
  return {
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: 0,
    DATABASE_URL: TEST_DATABASE_URL,
    REDIS_URL: 'redis://127.0.0.1:6379',
    S3_ENDPOINT: TEST_S3.endpoint || 'http://127.0.0.1:9000',
    S3_REGION: TEST_S3.region,
    S3_BUCKET: TEST_S3.bucket,
    S3_ACCESS_KEY_ID: TEST_S3.accessKeyId || 'unused',
    S3_SECRET_ACCESS_KEY: TEST_S3.secretAccessKey || 'unused',
    S3_FORCE_PATH_STYLE: true,
    S3_PUBLIC_ENDPOINT: undefined,
    UPLOAD_URL_TTL_SECONDS: 900,
    MAX_ARTIFACT_SIZE_BYTES: 1024 * 1024,
    DOWNLOAD_URL_TTL_SECONDS: 300,
    REGISTRATION_RATE_LIMIT_PER_HOUR: 1000,
    REGISTRATION_QUOTA_PER_APPLICATION_PER_DAY: 100_000,
    LAST_SEEN_WRITE_INTERVAL_SECONDS: 300,
    UPDATE_REPORT_RATE_LIMIT_PER_HOUR: 1000,
    UPDATE_REPORT_QUOTA_PER_APPLICATION_PER_DAY: 100_000,
    WEBHOOK_ALLOW_PRIVATE_TARGETS: false,
    WEBHOOK_ALLOW_INSECURE_HTTP: false,
    CORS_ORIGINS: [],
    TRUST_PROXY: false,
    JWT_ACCESS_SECRET: 'integration-test-access-secret-0123456789',
    ACCESS_TOKEN_TTL_SECONDS: 900,
    REFRESH_TOKEN_TTL_SECONDS: 3600,
    SESSION_MAX_AGE_SECONDS: 86400,
    LOGIN_RATE_LIMIT_ATTEMPTS: 5,
    LOGIN_RATE_LIMIT_WINDOW_SECONDS: 900,
    INVITATION_EMAIL_RATE_LIMIT_PER_HOUR: 1000,
    WEBHOOK_PING_RATE_LIMIT_PER_HOUR: 1000,
    SMTP_URL: undefined,
    MAIL_FROM: undefined,
    PUBLIC_URL: undefined,
    ...overrides,
  };
}

/** Redis stand-in: the API only uses Redis for readiness and rate limiting. */
const fakeRedis = {
  status: 'ready',
  connect: () => Promise.resolve(),
  quit: () => Promise.resolve('OK'),
  disconnect: () => undefined,
  ping: () => Promise.resolve('PONG'),
};

/**
 * Drops and recreates the public schema, then migrates. Refuses unless the
 * database name contains "test" so a misconfigured URL cannot wipe real data.
 */
export async function resetDatabase(): Promise<void> {
  const name = new URL(TEST_DATABASE_URL).pathname.replace(/^\//, '');
  if (!/test/i.test(name)) {
    throw new Error(
      `Refusing to reset database "${name}": TEST_DATABASE_URL must name a scratch database containing "test"`,
    );
  }
  const dataSource = createAppDataSource(TEST_DATABASE_URL);
  await dataSource.initialize();
  try {
    await dataSource.query('DROP SCHEMA public CASCADE');
    await dataSource.query('CREATE SCHEMA public');
    await dataSource.runMigrations();
  } finally {
    await dataSource.destroy();
  }
}

export interface Session {
  accessToken: string;
  refreshToken: string;
}

export interface Harness {
  app: INestApplication;
  server: Server;
  dataSource: DataSource;
  clock: TestClock;
  hasher: PasswordHasher;
  createUser(email: string, displayName?: string): Promise<string>;
  login(email: string, password?: string): Promise<Session>;
  /** Runs the worker's artifact verification once (ADR 0015) against the test bucket. */
  verifyArtifacts(): Promise<VerificationRun>;
  /** Runs verification every few milliseconds until stopped, like a worker would. */
  startArtifactVerifier(): () => Promise<void>;
  as(token: string | Session): {
    get(path: string): request.Test;
    post(path: string, body?: object): request.Test;
    patch(path: string, body?: object): request.Test;
    put(path: string, body?: object): request.Test;
    delete(path: string): request.Test;
  };
  close(): Promise<void>;
}

/** Boots the full AppModule over HTTP against the test database. */
export async function startHarness(config: ApiEnv = testConfig()): Promise<Harness> {
  await resetDatabase();
  const clock = new TestClock();
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(API_CONFIG)
    .useValue(config)
    .overrideProvider(REDIS)
    .useValue(fakeRedis)
    .overrideProvider(RATE_LIMITER)
    .useValue(new InMemoryRateLimiter())
    .overrideProvider(CLOCK)
    .useValue(clock)
    .compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({ bodyParser: false });
  configureApp(app, { CORS_ORIGINS: [], TRUST_PROXY: config.TRUST_PROXY });
  await app.init();
  const server = app.getHttpServer() as Server;
  const dataSource = app.get<DataSource>(DATA_SOURCE);
  const hasher = new PasswordHasher();
  const storage = app.get<ArtifactStorage>(ARTIFACT_STORAGE);
  const verifyArtifacts = () =>
    verifyDueArtifacts(dataSource, storage, {
      leaseSeconds: 60,
      retrySeconds: 1,
      limit: 100,
      now: () => clock.now(),
    });

  return {
    app,
    server,
    dataSource,
    clock,
    hasher,
    async createUser(email, displayName = email) {
      const user = await dataSource.manager.save(
        dataSource.manager.create(UserEntity, {
          emailNormalized: email,
          displayName,
          passwordHash: await hasher.hash(PASSWORD),
          status: 'active',
          activationTokenHash: null,
          activationExpiresAt: null,
          // An established account, as after an emailed activation (ADR 0022).
          emailVerifiedAt: new Date(),
        }),
      );
      return user.id;
    },
    async login(email, password = PASSWORD) {
      const response = await request(server)
        .post('/v1/auth/login')
        .send({ email, password })
        .expect(200);
      const body = response.body as Session;
      return { accessToken: body.accessToken, refreshToken: body.refreshToken };
    },
    verifyArtifacts,
    startArtifactVerifier() {
      let stopped = false;
      const loop = (async () => {
        while (!stopped) {
          await verifyArtifacts();
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      })();
      return async () => {
        stopped = true;
        await loop;
      };
    },
    as(token) {
      const bearer = typeof token === 'string' ? token : token.accessToken;
      const auth = { Authorization: `Bearer ${bearer}` };
      return {
        get: (path) => request(server).get(path).set(auth),
        post: (path, body = {}) => request(server).post(path).set(auth).send(body),
        patch: (path, body = {}) => request(server).patch(path).set(auth).send(body),
        put: (path, body = {}) => request(server).put(path).set(auth).send(body),
        delete: (path) => request(server).delete(path).set(auth),
      };
    },
    close: () => app.close(),
  };
}
