import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import type {
  ActivationTokenResponse,
  AddMemberRequest,
  AddMemberResponse,
  Member,
  Page,
  PageQuery,
  UpdateMemberRequest,
} from '@shipmap/contracts';
import { MembershipEntity, OrganizationEntity, UserEntity } from '@shipmap/database';
import {
  evaluateMembershipChange,
  isRole,
  normalizeEmail,
  type MembershipChangeDenial,
  type Role,
} from '@shipmap/domain';
import type { DataSource, EntityManager } from 'typeorm';
import { AccessService } from '../access/access.service';
import { AuditService } from '../audit/audit.service';
import type { Actor } from '../auth/current.decorator';
import { ApiError } from '../common/api-error';
import { toMember } from '../common/mappers';
import { decodeCursor, toPage } from '../common/pagination';
import { generateSecret, sha256Hex } from '../common/secrets';
import { MailService } from '../mail/mail.service';
import { addedToOrganizationEmail, invitationEmail } from '@shipmap/domain';
import { RATE_LIMITER, type RateLimiter } from '../auth/rate-limiter';
import type { ApiEnv } from '../config/env';
import { API_CONFIG, CLOCK, DATA_SOURCE, type Clock } from '../providers';

const ACTIVATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const DENIAL_MESSAGES: Record<MembershipChangeDenial, string> = {
  insufficient_permission: 'Insufficient permission',
  cannot_grant_owner: 'Only owners can grant the owner role',
  cannot_modify_owner: 'Only owners can change or remove an owner',
  cannot_change_own_role: 'You cannot change your own role',
  last_owner: 'An organization must keep at least one owner',
};

const HOUR_SECONDS = 3600;
/** Invitations or notices one address can get per hour, across organizations. */
const INVITATION_EMAILS_PER_RECIPIENT_PER_HOUR = 5;

function denialError(denial: MembershipChangeDenial): ApiError {
  const status = denial === 'last_owner' ? HttpStatus.CONFLICT : HttpStatus.FORBIDDEN;
  return new ApiError(status, denial, DENIAL_MESSAGES[denial]);
}

@Injectable()
export class MembersService {
  constructor(
    @Inject(DATA_SOURCE) private readonly dataSource: DataSource,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(API_CONFIG) private readonly config: ApiEnv,
    @Inject(RATE_LIMITER) private readonly rateLimiter: RateLimiter,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly mail: MailService,
  ) {}

  /**
   * Bounds the email that adding and re-inviting members send to typed
   * addresses: per organization and per address, per hour. Refusing rolls
   * the whole change back, so nothing is added without its email.
   */
  private async limitInvitationEmail(organizationId: string, email: string): Promise<void> {
    if (!this.mail.enabled) {
      return;
    }
    const organizationKey = `invitation-email:organization:${organizationId}`;
    const recipientKey = `invitation-email:recipient:${sha256Hex(email)}`;
    const [organizationAllowed, recipientAllowed] = await Promise.all([
      this.rateLimiter.consume(
        organizationKey,
        this.config.INVITATION_EMAIL_RATE_LIMIT_PER_HOUR,
        HOUR_SECONDS,
      ),
      this.rateLimiter.consume(
        recipientKey,
        INVITATION_EMAILS_PER_RECIPIENT_PER_HOUR,
        HOUR_SECONDS,
      ),
    ]);
    if (!organizationAllowed || !recipientAllowed) {
      const retryAfter = await this.rateLimiter.secondsUntilReset(
        organizationAllowed ? recipientKey : organizationKey,
      );
      throw ApiError.rateLimited(
        'rate_limited',
        'Too many invitation emails; try again later',
        retryAfter ?? undefined,
      );
    }
  }

  async list(actor: Actor, organizationId: string, query: PageQuery): Promise<Page<Member>> {
    await this.access.requireOrganization(actor.principal, organizationId, 'members.read');
    const cursor = decodeCursor(query.cursor);
    const builder = this.dataSource
      .getRepository(MembershipEntity)
      .createQueryBuilder('m')
      .where('m.organization_id = :organizationId', { organizationId })
      .orderBy('m.created_at', 'ASC')
      .addOrderBy('m.id', 'ASC')
      .limit(query.limit + 1);
    if (cursor) {
      builder.andWhere('(m.created_at, m.id) > (:t, :i)', { t: cursor.createdAt, i: cursor.id });
    }
    const memberships = await builder.getMany();
    const users = await this.usersById(
      this.dataSource.manager,
      memberships.map((membership) => membership.userId),
    );
    return toPage(memberships, query.limit, (membership) =>
      toMember(membership, this.mustGet(users, membership.userId)),
    );
  }

  async add(
    actor: Actor,
    organizationId: string,
    input: AddMemberRequest,
  ): Promise<AddMemberResponse> {
    const email = normalizeEmail(input.email);
    if (!email) {
      throw ApiError.validation([{ path: 'email', message: 'must be a valid email address' }]);
    }
    const now = this.clock.now();

    return this.dataSource.transaction(async (manager) => {
      const actorRole = await this.lockAndAuthorize(manager, actor, organizationId);
      const denial = evaluateMembershipChange({
        actorRole,
        actorIsTarget: false,
        targetCurrentRole: null,
        targetNewRole: input.role,
        ownerCount: await this.ownerCount(manager, organizationId),
      });
      if (denial) {
        throw denialError(denial);
      }

      let user = await manager.findOneBy(UserEntity, { emailNormalized: email });
      let activationToken: string | undefined;
      let activationExpiresAt: Date | undefined;
      if (user) {
        const existing = await manager.findOneBy(MembershipEntity, {
          organizationId,
          userId: user.id,
        });
        if (existing) {
          throw ApiError.conflict('already_member', 'User is already a member');
        }
        // ADR 0022: an account joins another organization only if its owner
        // proved the mailbox, or it is pending with a token nobody but the
        // mailbox has seen. Otherwise whoever added the address first (and
        // got the token) could hold this organization's role.
        const untouchedPending = user.status === 'pending' && !user.activationTokenDisclosed;
        if (!user.emailVerifiedAt && !untouchedPending) {
          throw ApiError.conflict(
            'account_unverified',
            'This address has an account whose owner has not confirmed the mailbox yet. They can confirm it by resetting their password by email, or an instance administrator can confirm it.',
          );
        }
      } else {
        activationToken = generateSecret();
        activationExpiresAt = new Date(now.getTime() + ACTIVATION_TTL_MS);
        user = await manager.save(
          manager.create(UserEntity, {
            emailNormalized: email,
            displayName: input.displayName ?? email.slice(0, email.indexOf('@')),
            passwordHash: null,
            status: 'pending',
            activationTokenHash: sha256Hex(activationToken),
            activationExpiresAt,
          }),
        );
      }

      const membership = await manager.save(
        manager.create(MembershipEntity, { organizationId, userId: user.id, role: input.role }),
      );
      await this.audit.record(manager, {
        organizationId,
        applicationId: null,
        actor: { type: 'user', id: actor.principal.userId },
        action: 'member.added',
        resourceType: 'membership',
        resourceId: membership.id,
        requestId: actor.requestId,
        details: {
          userId: user.id,
          role: input.role,
          accountCreated: activationToken !== undefined,
        },
      });

      // An invitation for a new account, a note for an active one; a pending
      // account that joins another organization relies on its first invitation.
      const recipient = { userId: user.id, email: user.emailNormalized };
      if (activationToken || user.status === 'active') {
        await this.limitInvitationEmail(organizationId, user.emailNormalized);
      }
      let emailQueued = false;
      if (activationToken && activationExpiresAt) {
        const token = activationToken;
        const expiresAt = activationExpiresAt;
        const { organizationName, inviterName } = await this.invitationContext(
          manager,
          organizationId,
          actor,
        );
        emailQueued = await this.mail.queue(manager, recipient, (publicUrl) =>
          invitationEmail({
            publicUrl,
            organizationName,
            inviterName,
            role: input.role,
            activationToken: token,
            expiresAt,
          }),
        );
      } else if (user.status === 'active') {
        const { organizationName, inviterName } = await this.invitationContext(
          manager,
          organizationId,
          actor,
        );
        emailQueued = await this.mail.queue(manager, recipient, (publicUrl) =>
          addedToOrganizationEmail({ publicUrl, organizationName, inviterName, role: input.role }),
        );
      }

      const response: AddMemberResponse = { member: toMember(membership, user), emailQueued };
      if (activationToken && activationExpiresAt) {
        response.activationExpiresAt = activationExpiresAt.toISOString();
        // With email on the token goes only to the mailbox, so activating
        // proves the address; otherwise it is shown here once (ADR 0022).
        if (!emailQueued) {
          response.activationToken = activationToken;
          await manager.update(UserEntity, { id: user.id }, { activationTokenDisclosed: true });
        }
      }
      return response;
    });
  }

  async updateRole(
    actor: Actor,
    organizationId: string,
    userId: string,
    input: UpdateMemberRequest,
  ): Promise<Member> {
    return this.dataSource.transaction(async (manager) => {
      const { membership, user } = await this.changeTarget(
        manager,
        actor,
        organizationId,
        userId,
        input.role,
      );
      const before = membership.role;
      if (before === input.role) {
        return toMember(membership, user);
      }
      membership.role = input.role;
      const saved = await manager.save(membership);
      await this.audit.record(manager, {
        organizationId,
        applicationId: null,
        actor: { type: 'user', id: actor.principal.userId },
        action: 'member.role_changed',
        resourceType: 'membership',
        resourceId: membership.id,
        requestId: actor.requestId,
        details: { userId, before: { role: before }, after: { role: input.role } },
      });
      return toMember(saved, user);
    });
  }

  /**
   * Replaces the activation token of a pending member, e.g. after it expired.
   * The old token stops working. Same rules as changing the member: owners
   * and admins, and only owners for a pending owner.
   *
   * A pending account can belong to several organizations (adding an existing
   * email creates no token). Whoever holds the token takes over the account
   * and every membership it has, so the token is only reissued while the
   * account belongs to this organization alone; otherwise an admin here could
   * gain the member's access to another tenant.
   */
  async reissueActivation(
    actor: Actor,
    organizationId: string,
    userId: string,
  ): Promise<ActivationTokenResponse> {
    return this.dataSource.transaction(async (manager) => {
      const actorRole = await this.lockAndAuthorize(manager, actor, organizationId);
      const membership = await manager.findOneBy(MembershipEntity, { organizationId, userId });
      if (!membership || !isRole(membership.role)) {
        throw ApiError.notFound('Member');
      }
      const denial = evaluateMembershipChange({
        actorRole,
        actorIsTarget: userId === actor.principal.userId,
        targetCurrentRole: membership.role,
        targetNewRole: membership.role,
        ownerCount: await this.ownerCount(manager, organizationId),
      });
      if (denial) {
        throw denialError(denial);
      }
      // Serializes with activation, which locks the same row.
      const user = await manager
        .getRepository(UserEntity)
        .createQueryBuilder('u')
        .setLock('pessimistic_write')
        .where('u.id = :userId', { userId })
        .getOneOrFail();
      if (user.status !== 'pending') {
        throw ApiError.conflict('not_pending', 'The member has already activated their account');
      }
      const elsewhere = await manager
        .getRepository(MembershipEntity)
        .createQueryBuilder('m')
        .where('m.user_id = :userId', { userId })
        .andWhere('m.organization_id <> :organizationId', { organizationId })
        .getCount();
      if (elsewhere > 0) {
        throw ApiError.conflict(
          'pending_account_shared',
          'The pending account also belongs to another organization; remove it there first',
        );
      }

      await this.limitInvitationEmail(organizationId, user.emailNormalized);
      const activationToken = generateSecret();
      const activationExpiresAt = new Date(this.clock.now().getTime() + ACTIVATION_TTL_MS);
      user.activationTokenHash = sha256Hex(activationToken);
      user.activationExpiresAt = activationExpiresAt;
      const saved = await manager.save(user);
      await this.audit.record(manager, {
        organizationId,
        applicationId: null,
        actor: { type: 'user', id: actor.principal.userId },
        action: 'member.activation_reissued',
        resourceType: 'membership',
        resourceId: membership.id,
        requestId: actor.requestId,
        details: { userId, expiresAt: activationExpiresAt.toISOString() },
      });
      const { organizationName, inviterName } = await this.invitationContext(
        manager,
        organizationId,
        actor,
      );
      const role = membership.role;
      const emailQueued = await this.mail.queue(
        manager,
        { userId: saved.id, email: saved.emailNormalized },
        (publicUrl) =>
          invitationEmail({
            publicUrl,
            organizationName,
            inviterName,
            role,
            activationToken,
            expiresAt: activationExpiresAt,
          }),
      );
      // Same rule as adding (ADR 0022): emailed tokens are not shown here.
      await manager.update(
        UserEntity,
        { id: saved.id },
        { activationTokenDisclosed: !emailQueued },
      );
      return {
        member: toMember(membership, saved),
        ...(emailQueued ? {} : { activationToken }),
        activationExpiresAt: activationExpiresAt.toISOString(),
        emailQueued,
      };
    });
  }

  async remove(actor: Actor, organizationId: string, userId: string): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const { membership } = await this.changeTarget(manager, actor, organizationId, userId, null);
      await manager.delete(MembershipEntity, { id: membership.id });
      await this.audit.record(manager, {
        organizationId,
        applicationId: null,
        actor: { type: 'user', id: actor.principal.userId },
        action: 'member.removed',
        resourceType: 'membership',
        resourceId: membership.id,
        requestId: actor.requestId,
        details: { userId, role: membership.role },
      });
    });
  }

  /**
   * Locks the organization row so concurrent membership changes serialize and
   * the last-owner invariant cannot be broken by racing requests, then
   * re-reads the actor's role under that lock.
   */
  private async lockAndAuthorize(
    manager: EntityManager,
    actor: Actor,
    organizationId: string,
  ): Promise<Role> {
    await manager
      .getRepository(OrganizationEntity)
      .createQueryBuilder('o')
      .setLock('pessimistic_write')
      .where('o.id = :organizationId', { organizationId })
      .getOne();
    const { role } = await this.access.requireOrganization(
      actor.principal,
      organizationId,
      'organization.read',
      manager,
    );
    return role;
  }

  private async changeTarget(
    manager: EntityManager,
    actor: Actor,
    organizationId: string,
    userId: string,
    newRole: Role | null,
  ): Promise<{ membership: MembershipEntity; user: UserEntity }> {
    const actorRole = await this.lockAndAuthorize(manager, actor, organizationId);
    const membership = await manager.findOneBy(MembershipEntity, { organizationId, userId });
    if (!membership || !isRole(membership.role)) {
      throw ApiError.notFound('Member');
    }
    const denial = evaluateMembershipChange({
      actorRole,
      actorIsTarget: userId === actor.principal.userId,
      targetCurrentRole: membership.role,
      targetNewRole: newRole,
      ownerCount: await this.ownerCount(manager, organizationId),
    });
    if (denial) {
      throw denialError(denial);
    }
    const user = await manager.findOneByOrFail(UserEntity, { id: userId });
    return { membership, user };
  }

  /** Names for an invitation: the organization and the person who added the member. */
  private async invitationContext(
    manager: EntityManager,
    organizationId: string,
    actor: Actor,
  ): Promise<{ organizationName: string; inviterName: string }> {
    const organization = await manager.findOneByOrFail(OrganizationEntity, { id: organizationId });
    const inviter = await manager.findOneBy(UserEntity, { id: actor.principal.userId });
    return {
      organizationName: organization.name,
      inviterName: inviter?.displayName ?? 'An admin',
    };
  }

  private ownerCount(manager: EntityManager, organizationId: string): Promise<number> {
    return manager.countBy(MembershipEntity, { organizationId, role: 'owner' });
  }

  private async usersById(manager: EntityManager, ids: string[]): Promise<Map<string, UserEntity>> {
    if (ids.length === 0) {
      return new Map();
    }
    const users = await manager
      .getRepository(UserEntity)
      .createQueryBuilder('u')
      .where('u.id IN (:...ids)', { ids })
      .getMany();
    return new Map(users.map((user) => [user.id, user]));
  }

  private mustGet(users: Map<string, UserEntity>, id: string): UserEntity {
    const user = users.get(id);
    if (!user) {
      throw new Error(`Membership references missing user ${id}`);
    }
    return user;
  }
}
