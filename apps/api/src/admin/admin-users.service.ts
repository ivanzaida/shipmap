import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import type {
  AdminAuditEntry,
  AdminPasswordResetResponse,
  AdminUser,
  AdminUserDetail,
  AdminUserQuery,
  AdminUserSummary,
  AuditQuery,
  DisableUserResponse,
  Page,
  RoleName,
  SoleOwnerDetails,
} from '@shipmap/contracts';
import {
  AuditLogEntity,
  AuthSessionEntity,
  MembershipEntity,
  OrganizationEntity,
  UserEntity,
} from '@shipmap/database';
import {
  evaluateDisableUser,
  evaluateInstanceAdminChange,
  PASSWORD_RESET_TTL_SECONDS,
  statusAfterEnable,
  type DisableUserDenial,
  type InstanceAdminChangeDenial,
} from '@shipmap/domain';
import { IsNull, MoreThan, type DataSource, type EntityManager } from 'typeorm';
import { AccessService } from '../access/access.service';
import { AuditService } from '../audit/audit.service';
import type { Actor } from '../auth/current.decorator';
import { ApiError } from '../common/api-error';
import { toAuditEntry } from '../common/mappers';
import { decodeCursor, toPage } from '../common/pagination';
import { generateSecret, sha256Hex } from '../common/secrets';
import type { ApiEnv } from '../config/env';
import { API_CONFIG, CLOCK, DATA_SOURCE, type Clock } from '../providers';
import { lockInstanceAdmins } from './instance-admin-lock';

const DENIALS: Record<DisableUserDenial | InstanceAdminChangeDenial, [HttpStatus, string]> = {
  cannot_disable_self: [HttpStatus.FORBIDDEN, 'You cannot disable your own account'],
  last_instance_admin: [
    HttpStatus.CONFLICT,
    'At least one active instance administrator must remain',
  ],
  sole_owner: [
    HttpStatus.CONFLICT,
    'The account is the only active owner of an organization; make someone else an owner first',
  ],
  user_not_active: [HttpStatus.CONFLICT, 'Only an active account can do this'],
};

function denialError(denial: keyof typeof DENIALS, details?: unknown): ApiError {
  const [status, message] = DENIALS[denial];
  return new ApiError(status, denial, message, details);
}

export function toAdminUser(user: UserEntity): AdminUser {
  return {
    id: user.id,
    email: user.emailNormalized,
    displayName: user.displayName,
    status: user.status,
    instanceAdmin: user.isInstanceAdmin,
    createdAt: user.createdAt.toISOString(),
    disabledAt: user.disabledAt?.toISOString() ?? null,
    emailVerified: user.emailVerifiedAt !== null,
  };
}

/** `%`, `_` and `\` match literally in a LIKE pattern built from user input. */
function likePattern(text: string): string {
  return `%${text.toLowerCase().replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

/**
 * Instance administration of accounts (ADR 0018). Every method re-checks that
 * the caller is an active instance administrator inside its own transaction;
 * changes to who is an administrator, and disabling, serialize on one
 * advisory lock so the last active administrator cannot be lost to a race.
 */
@Injectable()
export class AdminUsersService {
  constructor(
    @Inject(DATA_SOURCE) private readonly dataSource: DataSource,
    @Inject(API_CONFIG) private readonly config: ApiEnv,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly access: AccessService,
    private readonly audit: AuditService,
  ) {}

  async list(actor: Actor, query: AdminUserQuery): Promise<Page<AdminUserSummary>> {
    await this.access.requireInstanceAdmin(actor.principal);
    const cursor = decodeCursor(query.cursor);
    const builder = this.dataSource
      .getRepository(UserEntity)
      .createQueryBuilder('u')
      .orderBy('u.created_at', 'ASC')
      .addOrderBy('u.id', 'ASC')
      .limit(query.limit + 1);
    if (cursor) {
      builder.andWhere('(u.created_at, u.id) > (:t, :i)', { t: cursor.createdAt, i: cursor.id });
    }
    if (query.q !== undefined) {
      builder.andWhere(
        "(u.email_normalized LIKE :q ESCAPE '\\' OR lower(u.display_name) LIKE :q ESCAPE '\\')",
        { q: likePattern(query.q) },
      );
    }
    if (query.status !== undefined) {
      builder.andWhere('u.status = :status', { status: query.status });
    }
    if (query.instanceAdmin !== undefined) {
      builder.andWhere('u.is_instance_admin = :admin', { admin: query.instanceAdmin === 'true' });
    }
    const page = toPage(await builder.getMany(), query.limit, (user) => user);
    return { items: await this.summaries(page.items), nextCursor: page.nextCursor };
  }

  async get(actor: Actor, userId: string): Promise<AdminUserDetail> {
    await this.access.requireInstanceAdmin(actor.principal);
    const user = await this.dataSource.manager.findOneBy(UserEntity, { id: userId });
    if (!user) {
      throw ApiError.notFound('User');
    }
    const [summary] = await this.summaries([user]);
    const activeSessions = await this.dataSource.manager.countBy(AuthSessionEntity, {
      userId,
      revokedAt: IsNull(),
      expiresAt: MoreThan(this.clock.now()),
    });
    if (!summary) {
      throw new Error('summary missing for a loaded user');
    }
    return { ...summary, activeSessions };
  }

  /** Accounts with their memberships and last sign-in, in two queries for the whole page. */
  private async summaries(users: UserEntity[]): Promise<AdminUserSummary[]> {
    if (users.length === 0) {
      return [];
    }
    const ids = users.map((user) => user.id);
    const memberships = await this.dataSource
      .getRepository(MembershipEntity)
      .createQueryBuilder('m')
      .innerJoin(OrganizationEntity, 'o', 'o.id = m.organization_id')
      .select('m.user_id', 'userId')
      .addSelect('o.id', 'id')
      .addSelect('o.slug', 'slug')
      .addSelect('o.name', 'name')
      .addSelect('m.role', 'role')
      .where('m.user_id IN (:...ids)', { ids })
      .orderBy('o.slug', 'ASC')
      .getRawMany<{ userId: string; id: string; slug: string; name: string; role: RoleName }>();
    const signIns = await this.dataSource.query<{ user_id: string; last: Date }[]>(
      `SELECT user_id, max(created_at) AS last FROM auth_sessions
        WHERE user_id = ANY($1::uuid[]) GROUP BY user_id`,
      [ids],
    );
    const lastSignIn = new Map(signIns.map((row) => [row.user_id, row.last]));
    return users.map((user) => ({
      ...toAdminUser(user),
      memberships: memberships
        .filter((row) => row.userId === user.id)
        .map((row) => ({
          organizationId: row.id,
          organizationSlug: row.slug,
          organizationName: row.name,
          role: row.role,
        })),
      lastSignInAt: lastSignIn.get(user.id)?.toISOString() ?? null,
    }));
  }

  /**
   * Disables an account: it can no longer sign in, every live session (and
   * with it every refresh token) is revoked, and any pending activation or
   * password-reset token is erased. Memberships and audit history stay.
   * Refused for oneself, for the last active instance administrator, and
   * while the account is the only active owner of an organization: ownership
   * is never transferred implicitly. Disabling a disabled account is a no-op.
   */
  async disable(actor: Actor, userId: string): Promise<DisableUserResponse> {
    const now = this.clock.now();
    return this.dataSource.transaction(async (manager) => {
      await lockInstanceAdmins(manager);
      await this.access.requireInstanceAdmin(actor.principal, manager);
      // Same order as membership changes: organization rows, then the user row.
      const ownedOrganizations = await manager.query<{ id: string; slug: string; name: string }[]>(
        `SELECT o.id, o.slug, o.name
           FROM organizations o
           JOIN memberships m ON m.organization_id = o.id
          WHERE m.user_id = $1 AND m.role = 'owner'
          ORDER BY o.id
            FOR UPDATE OF o`,
        [userId],
      );
      const user = await this.lockUser(manager, userId);
      if (user.status === 'disabled') {
        return { user: toAdminUser(user), revokedSessions: 0 };
      }
      const soleOwned = await this.soleOwnedOrganizations(manager, userId, ownedOrganizations);
      const denial = evaluateDisableUser({
        actorIsTarget: userId === actor.principal.userId,
        targetIsActiveAdmin: user.isInstanceAdmin && user.status === 'active',
        activeAdminCount: await this.activeAdminCount(manager),
        soleOwnerOrganizationCount: soleOwned.length,
      });
      if (denial === 'sole_owner') {
        const details: SoleOwnerDetails = { organizations: soleOwned };
        throw denialError(denial, details);
      }
      if (denial) {
        throw denialError(denial);
      }

      const previousStatus = user.status;
      await manager.update(
        UserEntity,
        { id: user.id },
        {
          status: 'disabled',
          disabledAt: now,
          activationTokenHash: null,
          activationExpiresAt: null,
          passwordResetTokenHash: null,
          passwordResetExpiresAt: null,
        },
      );
      const revoked = await manager.update(
        AuthSessionEntity,
        { userId: user.id, revokedAt: IsNull() },
        { revokedAt: now, revokeReason: 'user_disabled' },
      );
      const revokedSessions = revoked.affected ?? 0;
      await this.audit.record(manager, {
        organizationId: null,
        applicationId: null,
        actor: { type: 'user', id: actor.principal.userId },
        action: 'user.disabled',
        resourceType: 'user',
        resourceId: user.id,
        requestId: actor.requestId,
        details: { before: { status: previousStatus }, revokedSessions },
      });
      const saved = await manager.findOneByOrFail(UserEntity, { id: user.id });
      return { user: toAdminUser(saved), revokedSessions };
    });
  }

  /**
   * Enables a disabled account. One that had set a password is active again;
   * one that never activated returns to pending and needs a new activation
   * token from an organization admin. Enabling an enabled account is a no-op.
   */
  async enable(actor: Actor, userId: string): Promise<AdminUser> {
    return this.dataSource.transaction(async (manager) => {
      await this.access.requireInstanceAdmin(actor.principal, manager);
      const user = await this.lockUser(manager, userId);
      if (user.status !== 'disabled') {
        return toAdminUser(user);
      }
      const status = statusAfterEnable(user.passwordHash !== null);
      await manager.update(UserEntity, { id: user.id }, { status, disabledAt: null });
      await this.audit.record(manager, {
        organizationId: null,
        applicationId: null,
        actor: { type: 'user', id: actor.principal.userId },
        action: 'user.enabled',
        resourceType: 'user',
        resourceId: user.id,
        requestId: actor.requestId,
        details: { after: { status } },
      });
      return toAdminUser(await manager.findOneByOrFail(UserEntity, { id: user.id }));
    });
  }

  /**
   * Records that the administrator knows this address belongs to the account
   * holder (ADR 0022), so other organizations can add it, for instances
   * without email. Idempotent; disabled accounts are refused.
   */
  async verifyEmail(actor: Actor, userId: string): Promise<AdminUser> {
    return this.dataSource.transaction(async (manager) => {
      await this.access.requireInstanceAdmin(actor.principal, manager);
      const user = await this.lockUser(manager, userId);
      if (user.status !== 'active') {
        throw denialError('user_not_active');
      }
      if (user.emailVerifiedAt) {
        return toAdminUser(user);
      }
      await manager.update(UserEntity, { id: user.id }, { emailVerifiedAt: this.clock.now() });
      await this.audit.record(manager, {
        organizationId: null,
        applicationId: null,
        actor: { type: 'user', id: actor.principal.userId },
        action: 'user.email_verified',
        resourceType: 'user',
        resourceId: user.id,
        requestId: actor.requestId,
        details: { via: 'administrator' },
      });
      return toAdminUser(await manager.findOneByOrFail(UserEntity, { id: user.id }));
    });
  }

  /** Grants or revokes the instance administrator flag; idempotent. */
  async setInstanceAdmin(actor: Actor, userId: string, grant: boolean): Promise<AdminUser> {
    return this.dataSource.transaction(async (manager) => {
      await lockInstanceAdmins(manager);
      await this.access.requireInstanceAdmin(actor.principal, manager);
      const user = await this.lockUser(manager, userId);
      const denial = evaluateInstanceAdminChange({
        grant,
        targetStatus: user.status,
        targetIsAdmin: user.isInstanceAdmin,
        activeAdminCount: await this.activeAdminCount(manager),
      });
      if (denial) {
        throw denialError(denial);
      }
      if (user.isInstanceAdmin === grant) {
        return toAdminUser(user);
      }
      await manager.update(UserEntity, { id: user.id }, { isInstanceAdmin: grant });
      await this.audit.record(manager, {
        organizationId: null,
        applicationId: null,
        actor: { type: 'user', id: actor.principal.userId },
        action: grant ? 'user.instance_admin_granted' : 'user.instance_admin_revoked',
        resourceType: 'user',
        resourceId: user.id,
        requestId: actor.requestId,
        details: {},
      });
      return toAdminUser(await manager.findOneByOrFail(UserEntity, { id: user.id }));
    });
  }

  /**
   * Issues a one-time password-reset token for an active account, for when
   * email is off or does not arrive (ADR 0018). Same token as the emailed
   * reset (ADR 0012): only its hash is stored, it expires after an hour,
   * replaces any earlier one, works once and signs out every session when
   * used. The token is returned here once and never logged or audited.
   */
  async issuePasswordReset(actor: Actor, userId: string): Promise<AdminPasswordResetResponse> {
    const expiresAt = new Date(this.clock.now().getTime() + PASSWORD_RESET_TTL_SECONDS * 1000);
    const resetToken = generateSecret();
    await this.dataSource.transaction(async (manager) => {
      await this.access.requireInstanceAdmin(actor.principal, manager);
      const user = await this.lockUser(manager, userId);
      if (user.status !== 'active' || !user.passwordHash) {
        throw denialError('user_not_active');
      }
      await manager.update(
        UserEntity,
        { id: user.id },
        {
          passwordResetTokenHash: sha256Hex(resetToken),
          passwordResetExpiresAt: expiresAt,
          // Handed to an administrator: using it proves nothing about the
          // mailbox (ADR 0022).
          passwordResetViaEmail: false,
        },
      );
      await this.audit.record(manager, {
        organizationId: null,
        applicationId: null,
        actor: { type: 'user', id: actor.principal.userId },
        action: 'user.password_reset_issued',
        resourceType: 'user',
        resourceId: user.id,
        requestId: actor.requestId,
        details: { expiresAt: expiresAt.toISOString() },
      });
    });
    const publicUrl = this.config.PUBLIC_URL;
    return {
      resetToken,
      resetUrl: publicUrl
        ? `${publicUrl}/reset-password#token=${encodeURIComponent(resetToken)}`
        : null,
      expiresAt: expiresAt.toISOString(),
    };
  }

  /**
   * Instance-level audit entries (no organization) and the entries of
   * organizations that were deleted, newest first. Entries of existing
   * organizations stay with those organizations.
   */
  async auditLog(actor: Actor, query: AuditQuery): Promise<Page<AdminAuditEntry>> {
    await this.access.requireInstanceAdmin(actor.principal);
    const cursor = decodeCursor(query.cursor);
    const builder = this.dataSource
      .getRepository(AuditLogEntity)
      .createQueryBuilder('l')
      .where(
        '(l.organization_id IS NULL OR NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = l.organization_id))',
      )
      .orderBy('l.created_at', 'DESC')
      .addOrderBy('l.id', 'DESC')
      .limit(query.limit + 1);
    if (cursor) {
      builder.andWhere('(l.created_at, l.id) < (:t, :i)', { t: cursor.createdAt, i: cursor.id });
    }
    const filters: [keyof Omit<AuditQuery, 'limit' | 'cursor'>, string][] = [
      ['action', 'l.action'],
      ['actorType', 'l.actor_type'],
      ['actorId', 'l.actor_id'],
      ['resourceType', 'l.resource_type'],
      ['resourceId', 'l.resource_id'],
    ];
    for (const [field, column] of filters) {
      const value = query[field];
      if (value !== undefined) {
        builder.andWhere(`${column} = :${field}`, { [field]: value });
      }
    }
    return toPage(await builder.getMany(), query.limit, (entry) => ({
      ...toAuditEntry(entry),
      organizationId: entry.organizationId,
    }));
  }

  private async lockUser(manager: EntityManager, userId: string): Promise<UserEntity> {
    const user = await manager
      .getRepository(UserEntity)
      .createQueryBuilder('u')
      .setLock('pessimistic_write')
      .where('u.id = :userId', { userId })
      .getOne();
    if (!user) {
      throw ApiError.notFound('User');
    }
    return user;
  }

  private activeAdminCount(manager: EntityManager): Promise<number> {
    return manager.countBy(UserEntity, { isInstanceAdmin: true, status: 'active' });
  }

  /** Of `organizations`, those with no active owner other than `userId`. */
  private async soleOwnedOrganizations(
    manager: EntityManager,
    userId: string,
    organizations: { id: string; slug: string; name: string }[],
  ): Promise<{ id: string; slug: string; name: string }[]> {
    if (organizations.length === 0) {
      return [];
    }
    const covered = await manager.query<{ organization_id: string }[]>(
      `SELECT DISTINCT m.organization_id
         FROM memberships m
         JOIN users u ON u.id = m.user_id
        WHERE m.organization_id = ANY($1::uuid[])
          AND m.role = 'owner' AND u.status = 'active' AND u.id <> $2`,
      [organizations.map((organization) => organization.id), userId],
    );
    const withOtherOwner = new Set(covered.map((row) => row.organization_id));
    return organizations.filter((organization) => !withOtherOwner.has(organization.id));
  }
}
