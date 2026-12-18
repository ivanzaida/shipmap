import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type {
  CreateEnrollmentTokenRequest,
  CreateEnrollmentTokenResponse,
  EnrollmentToken,
  EnrollmentTokenQuery,
  Page,
} from '@shipmap/contracts';
import { EnrollmentTokenEntity } from '@shipmap/database';
import { enrollmentTokenStatus } from '@shipmap/domain';
import { IsNull, type DataSource, type EntityManager } from 'typeorm';
import { AccessService } from '../access/access.service';
import { AuditService } from '../audit/audit.service';
import type { Actor } from '../auth/current.decorator';
import { ApiError } from '../common/api-error';
import { toEnrollmentToken } from '../common/mappers';
import { decodeCursor, toPage } from '../common/pagination';
import { formatToken, parseToken } from '../common/prefixed-token';
import { constantTimeEqualHex, generateSecret, sha256Hex } from '../common/secrets';
import { CLOCK, DATA_SOURCE, type Clock } from '../providers';

const DAY_MS = 24 * 60 * 60 * 1000;

/** One answer for every unusable token, so its state cannot be probed. */
export function invalidEnrollmentToken(): ApiError {
  return ApiError.forbidden(
    'invalid_enrollment_token',
    'The enrollment token is not valid for this application',
  );
}

/**
 * Enrollment tokens (ADR 0016): owners and admins issue them per private
 * channel; a registering installation presents one to join that channel.
 * Tokens are shown once and stored as SHA-256 hashes.
 */
@Injectable()
export class EnrollmentTokensService {
  constructor(
    @Inject(DATA_SOURCE) private readonly dataSource: DataSource,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly access: AccessService,
    private readonly audit: AuditService,
  ) {}

  async list(
    actor: Actor,
    applicationId: string,
    query: EnrollmentTokenQuery,
  ): Promise<Page<EnrollmentToken>> {
    await this.access.requireApplication(actor.principal, applicationId, 'credentials.manage');
    const cursor = decodeCursor(query.cursor);
    const builder = this.dataSource
      .getRepository(EnrollmentTokenEntity)
      .createQueryBuilder('t')
      .where('t.application_id = :applicationId', { applicationId })
      .orderBy('t.created_at', 'ASC')
      .addOrderBy('t.id', 'ASC')
      .limit(query.limit + 1);
    if (cursor) {
      builder.andWhere('(t.created_at, t.id) > (:t, :i)', { t: cursor.createdAt, i: cursor.id });
    }
    if (query.channelId) {
      builder.andWhere('t.channel_id = :channelId', { channelId: query.channelId });
    }
    const now = this.clock.now();
    return toPage(await builder.getMany(), query.limit, (entity) => toEnrollmentToken(entity, now));
  }

  async create(
    actor: Actor,
    channelId: string,
    input: CreateEnrollmentTokenRequest,
  ): Promise<CreateEnrollmentTokenResponse> {
    const now = this.clock.now();
    return this.dataSource.transaction(async (manager) => {
      const { application, channel } = await this.access.requireChannel(
        actor.principal,
        channelId,
        'credentials.manage',
        manager,
      );
      if (channel.visibility !== 'private') {
        throw ApiError.unprocessable(
          'channel_not_private',
          'Enrollment tokens are only for private channels; clients can choose public channels themselves',
        );
      }
      const id = randomUUID();
      const secret = generateSecret();
      const token = await manager.save(
        manager.create(EnrollmentTokenEntity, {
          id,
          organizationId: application.organizationId,
          applicationId: application.id,
          channelId: channel.id,
          name: input.name,
          secretHash: sha256Hex(secret),
          expiresAt:
            input.expiresInDays === undefined
              ? null
              : new Date(now.getTime() + input.expiresInDays * DAY_MS),
          maxUses: input.maxUses ?? null,
          useCount: 0,
          createdByUserId: actor.principal.userId,
          lastUsedAt: null,
          revokedAt: null,
        }),
      );
      await this.audit.record(manager, {
        organizationId: application.organizationId,
        applicationId: application.id,
        actor: { type: 'user', id: actor.principal.userId },
        action: 'enrollment_token.created',
        resourceType: 'enrollment_token',
        resourceId: token.id,
        requestId: actor.requestId,
        details: {
          applicationId: application.id,
          channelId: channel.id,
          name: token.name,
          expiresAt: token.expiresAt?.toISOString() ?? null,
          maxUses: token.maxUses,
        },
      });
      return {
        enrollmentToken: toEnrollmentToken(token, now),
        token: formatToken('sme', token.id, secret),
      };
    });
  }

  /** Idempotent: revoking a revoked token returns it unchanged. */
  async revoke(actor: Actor, tokenId: string): Promise<EnrollmentToken> {
    const now = this.clock.now();
    return this.dataSource.transaction(async (manager) => {
      const { application, enrollmentToken } = await this.access.requireEnrollmentToken(
        actor.principal,
        tokenId,
        'credentials.manage',
        manager,
      );
      const result = await manager.update(
        EnrollmentTokenEntity,
        { id: enrollmentToken.id, revokedAt: IsNull() },
        { revokedAt: now },
      );
      if (result.affected === 0) {
        return toEnrollmentToken(
          await manager.findOneByOrFail(EnrollmentTokenEntity, { id: enrollmentToken.id }),
          now,
        );
      }
      await this.audit.record(manager, {
        organizationId: application.organizationId,
        applicationId: application.id,
        actor: { type: 'user', id: actor.principal.userId },
        action: 'enrollment_token.revoked',
        resourceType: 'enrollment_token',
        resourceId: enrollmentToken.id,
        requestId: actor.requestId,
        details: {
          applicationId: application.id,
          channelId: enrollmentToken.channelId,
          name: enrollmentToken.name,
          useCount: enrollmentToken.useCount,
        },
      });
      return toEnrollmentToken({ ...enrollmentToken, revokedAt: now }, now);
    });
  }

  /**
   * Looks a presented token up for registration. Anything unusable for this
   * application — malformed, unknown, wrong secret, another application,
   * revoked, expired, used up — is the same 403.
   */
  async resolveForRegistration(
    presented: string,
    applicationId: string,
  ): Promise<EnrollmentTokenEntity> {
    const parsed = parseToken('sme', presented);
    if (!parsed) {
      throw invalidEnrollmentToken();
    }
    const token = await this.dataSource.manager.findOneBy(EnrollmentTokenEntity, {
      id: parsed.id,
    });
    if (
      !token ||
      !constantTimeEqualHex(token.secretHash, sha256Hex(parsed.secret)) ||
      token.applicationId !== applicationId ||
      enrollmentTokenStatus(token, this.clock.now()) !== 'active'
    ) {
      throw invalidEnrollmentToken();
    }
    return token;
  }

  /**
   * Counts one use inside the registration transaction. The conditions are
   * rechecked in the same statement, so concurrent registrations can never
   * pass the limit or use a token revoked a moment ago.
   */
  async spendUse(manager: EntityManager, tokenId: string, now: Date): Promise<void> {
    const rows = (await manager.query(
      `UPDATE enrollment_tokens
          SET use_count = use_count + 1, last_used_at = $2
        WHERE id = $1
          AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > $2)
          AND (max_uses IS NULL OR use_count < max_uses)
        RETURNING id`,
      [tokenId, now],
    )) as unknown;
    // TypeORM's postgres driver returns [rows, affectedCount] for UPDATE.
    const affected = Array.isArray(rows) && typeof rows[1] === 'number' ? rows[1] : 0;
    if (affected !== 1) {
      throw invalidEnrollmentToken();
    }
  }
}
