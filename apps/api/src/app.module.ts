import { HeadBucketCommand } from '@aws-sdk/client-s3';
import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { createAppDataSource } from '@shipmap/database';
import Redis from 'ioredis';
import { AccessService } from './access/access.service';
import { AdminController } from './admin/admin.controller';
import { AdminUsersService } from './admin/admin-users.service';
import { ApiKeysController } from './api-keys/api-keys.controller';
import { ApiKeysService } from './api-keys/api-keys.service';
import { ApplicationsController } from './applications/applications.controller';
import { ApplicationsService } from './applications/applications.service';
import { AuditController } from './audit/audit.controller';
import { AuditService } from './audit/audit.service';
import { AccessTokenService } from './auth/access-token.service';
import { AccountController } from './auth/account.controller';
import { IncomingWebhooksController } from './webhooks/incoming-webhooks.controller';
import { IncomingWebhooksService } from './webhooks/incoming-webhooks.service';
import { WebhooksController } from './webhooks/webhooks.controller';
import { WebhooksService } from './webhooks/webhooks.service';
import { AccountService } from './auth/account.service';
import { AuthController } from './auth/auth.controller';
import { AuthGuard } from './auth/auth.guard';
import { AuthService } from './auth/auth.service';
import { PasswordHasher } from './auth/password-hasher';
import { RATE_LIMITER, RedisRateLimiter } from './auth/rate-limiter';
import { ErrorEnvelopeFilter } from './common/error.filter';
import { parseApiEnv } from './config/env';
import { ConnectivityService } from './connectivity.service';
import { DeletionController } from './deletion/deletion.controller';
import { DeletionService } from './deletion/deletion.service';
import { HealthController } from './health/health.controller';
import { InstanceController } from './mail/instance.controller';
import { MailService } from './mail/mail.service';
import { HealthService } from './health/health.service';
import { HEALTH_CHECKS, type DependencyChecks } from './health/health.types';
import { MembersController } from './members/members.controller';
import { MembersService } from './members/members.service';
import { OrganizationsController } from './organizations/organizations.controller';
import { OrganizationsService } from './organizations/organizations.service';
import { ArtifactsService } from './releases/artifacts.service';
import { ChannelHeadsController } from './heads/channel-heads.controller';
import { ChannelHeadsService } from './heads/channel-heads.service';
import { ChannelReleasesService } from './releases/channel-releases.service';
import { ReleasesController } from './releases/releases.controller';
import { ReleasesService } from './releases/releases.service';
import { SigningKeysController } from './signing-keys/signing-keys.controller';
import { SigningKeysService } from './signing-keys/signing-keys.service';
import { ARTIFACT_STORAGE, S3ArtifactStorage } from './storage/artifact-storage';
import { DistributionService } from './distribution/distribution.service';
import { EnrollmentTokensController } from './enrollment/enrollment-tokens.controller';
import { EnrollmentTokensService } from './enrollment/enrollment-tokens.service';
import { InstallationsController } from './installations/installations.controller';
import { InstallationsService } from './installations/installations.service';
import { RolloutsController } from './rollouts/rollouts.controller';
import { RolloutsService } from './rollouts/rollouts.service';
import { ClientController } from './updates/client.controller';
import { UpdatesService } from './updates/updates.service';
import { MetricsController } from './metrics/metrics.controller';
import { NotificationsController } from './notifications/notifications.controller';
import { NotificationsService } from './notifications/notifications.service';
import { MetricsService } from './metrics/metrics.service';
import { TelemetryService } from './telemetry/telemetry.service';
import { API_CONFIG, CLOCK, DATA_SOURCE, REDIS, S3_CLIENT, systemClock } from './providers';
import { createS3Client } from './s3-client';

@Module({
  controllers: [
    HealthController,
    InstanceController,
    AuthController,
    AccountController,
    AdminController,
    WebhooksController,
    NotificationsController,
    IncomingWebhooksController,
    OrganizationsController,
    MembersController,
    ApplicationsController,
    ApiKeysController,
    AuditController,
    SigningKeysController,
    ReleasesController,
    ChannelHeadsController,
    RolloutsController,
    InstallationsController,
    EnrollmentTokensController,
    ClientController,
    MetricsController,
    DeletionController,
  ],
  providers: [
    NotificationsService,
    { provide: APP_FILTER, useClass: ErrorEnvelopeFilter },
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: CLOCK, useValue: systemClock },
    {
      provide: RATE_LIMITER,
      useFactory: (redis: Redis) => new RedisRateLimiter(redis),
      inject: [REDIS],
    },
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
    PasswordHasher,
    AccessTokenService,
    MailService,
    AuthService,
    AccountService,
    AdminUsersService,
    WebhooksService,
    IncomingWebhooksService,
    AccessService,
    AuditService,
    OrganizationsService,
    MembersService,
    ApplicationsService,
    ApiKeysService,
    SigningKeysService,
    ReleasesService,
    ArtifactsService,
    ChannelReleasesService,
    ChannelHeadsService,
    DistributionService,
    RolloutsService,
    InstallationsService,
    EnrollmentTokensService,
    UpdatesService,
    TelemetryService,
    MetricsService,
    DeletionService,
    {
      provide: ARTIFACT_STORAGE,
      useFactory: (s3: ReturnType<typeof createS3Client>, config: ReturnType<typeof parseApiEnv>) =>
        new S3ArtifactStorage(
          s3,
          createS3Client(config, config.S3_PUBLIC_ENDPOINT ?? config.S3_ENDPOINT),
          config.S3_BUCKET,
        ),
      inject: [S3_CLIENT, API_CONFIG],
    },
  ],
})
export class AppModule {}
