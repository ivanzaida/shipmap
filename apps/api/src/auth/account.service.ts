import { Inject, Injectable } from '@nestjs/common';
import type { RevokedSessionsResponse } from '@shipmap/contracts';
import { AuthSessionEntity, UserEntity } from '@shipmap/database';
import { DataSource, IsNull, Not, type EntityManager } from 'typeorm';
import { ApiError } from '../common/api-error';
import type { ApiEnv } from '../config/env';
import { API_CONFIG, CLOCK, DATA_SOURCE, type Clock } from '../providers';
import { MailService } from '../mail/mail.service';
import { passwordChangedEmail } from '../mail/templates';
import { PasswordHasher } from './password-hasher';
import { RATE_LIMITER, type RateLimiter } from './rate-limiter';
import type { UserPrincipal } from './principal';

/** Self-service account operations for the signed-in user. */
@Injectable()
export class AccountService {
  constructor(
    @Inject(DATA_SOURCE) private readonly dataSource: DataSource,
    @Inject(API_CONFIG) private readonly config: ApiEnv,
    @Inject(RATE_LIMITER) private readonly rateLimiter: RateLimiter,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly passwords: PasswordHasher,
    private readonly mail: MailService,
  ) {}

  /**
   * Replaces the password after re-verifying the current one, then signs the
   * user out everywhere except the calling session. A stolen access token
   * alone therefore cannot lock the owner out.
   */
  async changePassword(
    principal: UserPrincipal,
    currentPassword: string,
    newPassword: string,
  ): Promise<RevokedSessionsResponse> {
    const allowed = await this.rateLimiter.consume(
      `password-change:user:${principal.userId}`,
      this.config.LOGIN_RATE_LIMIT_ATTEMPTS,
      this.config.LOGIN_RATE_LIMIT_WINDOW_SECONDS,
    );
    if (!allowed) {
      throw ApiError.rateLimited();
    }
    if (currentPassword === newPassword) {
      throw ApiError.unprocessable(
        'password_unchanged',
        'The new password must differ from the current one',
      );
    }
    const newHash = await this.passwords.hash(newPassword);
    return this.dataSource.transaction(async (manager) => {
      const user = await manager
        .getRepository(UserEntity)
        .createQueryBuilder('user')
        .setLock('pessimistic_write')
        .where('user.id = :id', { id: principal.userId })
        .getOne();
      if (!user || user.status !== 'active' || !user.passwordHash) {
        throw ApiError.unauthorized();
      }
      if (!(await this.passwords.verify(user.passwordHash, currentPassword))) {
        // 403, not 401: the session is valid, only the proof of identity failed.
        throw ApiError.forbidden('invalid_current_password', 'The current password is incorrect');
      }
      // A pending reset link must not outlive the password it was meant to replace.
      await manager.update(
        UserEntity,
        { id: user.id },
        { passwordHash: newHash, passwordResetTokenHash: null, passwordResetExpiresAt: null },
      );
      const changedAt = this.clock.now();
      await this.mail.queue(
        manager,
        { userId: user.id, email: user.emailNormalized },
        (publicUrl) =>
          passwordChangedEmail({
            publicUrl,
            email: user.emailNormalized,
            changedAt,
            how: 'account',
          }),
      );
      return {
        revokedSessions: await this.revokeOthers(manager, principal, 'password_changed'),
      };
    });
  }

  /** Signs the user out of every session except the calling one. */
  revokeOtherSessions(principal: UserPrincipal): Promise<RevokedSessionsResponse> {
    return this.dataSource.transaction(async (manager) => ({
      revokedSessions: await this.revokeOthers(manager, principal, 'signed_out_elsewhere'),
    }));
  }

  private async revokeOthers(
    manager: EntityManager,
    principal: UserPrincipal,
    reason: string,
  ): Promise<number> {
    const result = await manager.update(
      AuthSessionEntity,
      { userId: principal.userId, id: Not(principal.sessionId), revokedAt: IsNull() },
      { revokedAt: this.clock.now(), revokeReason: reason },
    );
    return result.affected ?? 0;
  }
}
