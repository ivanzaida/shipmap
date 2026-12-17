import { Inject, Injectable } from '@nestjs/common';
import type {
  AlertKindName,
  NotificationSettings,
  UpdateNotificationRequest,
} from '@shipmap/contracts';
import { NotificationPreferenceEntity, UserEntity } from '@shipmap/database';
import {
  ALERT_KINDS,
  TEST_EMAIL_INTERVAL_SECONDS,
  alertDefault,
  isAlertAvailable,
  testEmail,
  type Role,
} from '@shipmap/domain';
import type { DataSource, EntityManager } from 'typeorm';
import { AccessService } from '../access/access.service';
import type { Actor } from '../auth/current.decorator';
import { ApiError } from '../common/api-error';
import { MailService } from '../mail/mail.service';
import { CLOCK, DATA_SOURCE, type Clock } from '../providers';

/**
 * A member's own email alerts per application (ADR 0012 §4). Anyone who can
 * read the application's releases may choose; operations alerts need
 * credentials.manage. Choices are personal, so they are not audited.
 */
@Injectable()
export class NotificationsService {
  constructor(
    @Inject(DATA_SOURCE) private readonly dataSource: DataSource,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly access: AccessService,
    private readonly mail: MailService,
  ) {}

  async get(actor: Actor, applicationId: string): Promise<NotificationSettings> {
    const manager = this.dataSource.manager;
    const { application, role } = await this.access.requireApplication(
      actor.principal,
      applicationId,
      'releases.read',
      manager,
    );
    const user = await manager.findOneByOrFail(UserEntity, { id: actor.principal.userId });
    return this.settings(manager, application.id, memberRole(role), user);
  }

  async update(
    actor: Actor,
    applicationId: string,
    alert: AlertKindName,
    input: UpdateNotificationRequest,
  ): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const { application, role } = await this.access.requireApplication(
        actor.principal,
        applicationId,
        'releases.read',
        manager,
      );
      if (!isAlertAvailable(memberRole(role), alert)) {
        throw ApiError.forbidden('insufficient_permission', 'Your role does not get this alert');
      }
      await manager.upsert(
        NotificationPreferenceEntity,
        {
          userId: actor.principal.userId,
          applicationId: application.id,
          organizationId: application.organizationId,
          alert,
          enabled: input.enabled,
        },
        ['userId', 'applicationId', 'alert'],
      );
    });
  }

  /** Queues one test email to the caller's own address, at most once a minute. */
  async sendTest(actor: Actor, applicationId: string): Promise<void> {
    if (!this.mail.enabled) {
      throw ApiError.conflict('email_disabled', 'Email is not set up on this server');
    }
    const now = this.clock.now();
    await this.dataSource.transaction(async (manager) => {
      const { application, organization } = await this.access.requireApplication(
        actor.principal,
        applicationId,
        'releases.read',
        manager,
      );
      const user = await manager.findOneOrFail(UserEntity, {
        where: { id: actor.principal.userId },
        lock: { mode: 'pessimistic_write' },
      });
      const recent = await manager.query<{ recent: boolean }[]>(
        `SELECT EXISTS (
           SELECT 1 FROM email_messages
            WHERE user_id = $1 AND kind = 'test'
              AND created_at > $2::timestamptz - make_interval(secs => $3)
         ) AS recent`,
        [user.id, now, TEST_EMAIL_INTERVAL_SECONDS],
      );
      if (recent[0]?.recent) {
        throw ApiError.rateLimited('rate_limited', 'Wait a minute before sending another');
      }
      await this.mail.queue(
        manager,
        { userId: user.id, email: user.emailNormalized },
        (publicUrl) =>
          testEmail({
            publicUrl,
            organization: { slug: organization.slug, name: organization.name },
            application: { slug: application.slug, name: application.name },
            email: user.emailNormalized,
            requestedAt: now,
          }),
      );
    });
  }

  private async settings(
    manager: EntityManager,
    applicationId: string,
    role: Role,
    user: UserEntity,
  ): Promise<NotificationSettings> {
    const chosen = await manager.findBy(NotificationPreferenceEntity, {
      userId: user.id,
      applicationId,
    });
    const byAlert = new Map(chosen.map((row) => [row.alert, row.enabled]));
    return {
      applicationId,
      email: user.emailNormalized,
      emailEnabled: this.mail.enabled,
      alerts: ALERT_KINDS.filter((kind) => isAlertAvailable(role, kind)).map((kind) => ({
        alert: kind,
        enabled: byAlert.get(kind) ?? alertDefault(role, kind),
        default: alertDefault(role, kind),
      })),
    };
  }
}

/** Actor routes are user sessions, which always have a role. */
function memberRole(role: Role | null): Role {
  if (!role) {
    throw ApiError.forbidden('user_credentials_required', 'This route requires a user session');
  }
  return role;
}
