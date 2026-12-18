import { Inject, Injectable } from '@nestjs/common';
import type { TokenPair } from '@shipmap/contracts';
import { AuthSessionEntity, RefreshTokenEntity, UserEntity } from '@shipmap/database';
import { normalizeEmail, PASSWORD_RESET_TTL_SECONDS } from '@shipmap/domain';
import { DataSource, type EntityManager } from 'typeorm';
import { ApiError } from '../common/api-error';
import { generateSecret, sha256Hex } from '../common/secrets';
import type { ApiEnv } from '../config/env';
import { API_CONFIG, CLOCK, DATA_SOURCE, type Clock } from '../providers';
import { AccessTokenService } from './access-token.service';
import { PasswordHasher } from './password-hasher';
import { MailService } from '../mail/mail.service';
import { passwordChangedEmail, passwordResetEmail } from '@shipmap/domain';
import { RATE_LIMITER, type RateLimiter } from './rate-limiter';
import type { UserPrincipal } from './principal';

const INVALID_CREDENTIALS = (): ApiError =>
  ApiError.unauthorized('invalid_credentials', 'Invalid email or password');
const INVALID_REFRESH = (): ApiError =>
  ApiError.unauthorized('invalid_refresh_token', 'Refresh token is invalid or expired');
const INVALID_ACTIVATION = (): ApiError =>
  ApiError.unauthorized('invalid_activation_token', 'Activation token is invalid or expired');
const INVALID_RESET = (): ApiError =>
  ApiError.unauthorized('invalid_reset_token', 'Reset link is invalid, used or expired');

/**
 * The User-Agent kept with a session so its owner can tell sessions apart:
 * control characters removed, at most 512 characters, null when absent.
 */
export function sessionUserAgent(raw: string | undefined): string | null {
  const clean = Array.from(raw ?? '')
    .filter((char) => {
      const code = char.charCodeAt(0);
      return code > 0x1f && code !== 0x7f;
    })
    .join('')
    .trim()
    .slice(0, 512);
  return clean === '' ? null : clean;
}

/**
 * Reset emails one address may trigger per LOGIN_RATE_LIMIT_WINDOW_SECONDS:
 * few, so the form cannot be used to flood someone's mailbox.
 */
const RESET_REQUESTS_PER_ACCOUNT = 3;

@Injectable()
export class AuthService {
  constructor(
    @Inject(DATA_SOURCE) private readonly dataSource: DataSource,
    @Inject(API_CONFIG) private readonly config: ApiEnv,
    @Inject(RATE_LIMITER) private readonly rateLimiter: RateLimiter,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly passwords: PasswordHasher,
    private readonly mail: MailService,
    private readonly accessTokens: AccessTokenService,
  ) {}

  async login(
    email: string,
    password: string,
    clientIp: string,
    userAgent?: string,
  ): Promise<TokenPair> {
    const normalized = normalizeEmail(email);
    const window = this.config.LOGIN_RATE_LIMIT_WINDOW_SECONDS;
    const limit = this.config.LOGIN_RATE_LIMIT_ATTEMPTS;
    const accountKey = `login:account:${sha256Hex(normalized ?? email)}`;
    const ipKey = `login:ip:${clientIp}`;
    const [accountAllowed, ipAllowed] = await Promise.all([
      this.rateLimiter.consume(accountKey, limit, window),
      this.rateLimiter.consume(ipKey, limit * 10, window),
    ]);
    if (!accountAllowed || !ipAllowed) {
      throw ApiError.rateLimited();
    }

    const user = normalized
      ? await this.dataSource.getRepository(UserEntity).findOneBy({ emailNormalized: normalized })
      : null;
    if (!user || user.status === 'pending' || !user.passwordHash) {
      await this.passwords.verifyAgainstDummy(password);
      throw INVALID_CREDENTIALS();
    }
    if (!(await this.passwords.verify(user.passwordHash, password))) {
      throw INVALID_CREDENTIALS();
    }
    // Told only to someone who knows the password, so it reveals nothing new.
    if (user.status !== 'active') {
      throw ApiError.forbidden(
        'account_disabled',
        'This account is disabled; ask an instance administrator',
      );
    }

    const now = this.clock.now();
    return this.dataSource.transaction(async (manager) => {
      const session = await manager.save(
        manager.create(AuthSessionEntity, {
          userId: user.id,
          expiresAt: new Date(now.getTime() + this.config.SESSION_MAX_AGE_SECONDS * 1000),
          lastUsedAt: now,
          revokedAt: null,
          revokeReason: null,
          userAgent: sessionUserAgent(userAgent),
        }),
      );
      return this.issuePair(manager, session, user.id, now);
    });
  }

  /**
   * Rotates a refresh token. Presenting an already-used token is treated as
   * theft: the whole session is revoked, invalidating every token from it.
   */
  async refresh(refreshToken: string): Promise<TokenPair> {
    const now = this.clock.now();
    const outcome = await this.dataSource.transaction(async (manager) => {
      const stored = await manager
        .getRepository(RefreshTokenEntity)
        .createQueryBuilder('token')
        .setLock('pessimistic_write')
        .where('token.token_hash = :hash', { hash: sha256Hex(refreshToken) })
        .getOne();
      if (!stored) {
        return { kind: 'invalid' } as const;
      }
      const session = await manager
        .getRepository(AuthSessionEntity)
        .createQueryBuilder('session')
        .setLock('pessimistic_write')
        .where('session.id = :id', { id: stored.sessionId })
        .getOneOrFail();

      if (session.revokedAt || session.expiresAt <= now) {
        return { kind: 'invalid' } as const;
      }
      if (stored.usedAt) {
        await this.revokeSession(manager, session, 'refresh_token_reuse', now);
        return { kind: 'invalid' } as const;
      }
      if (stored.expiresAt <= now) {
        return { kind: 'invalid' } as const;
      }
      const user = await manager.findOneBy(UserEntity, { id: session.userId });
      if (!user || user.status !== 'active') {
        await this.revokeSession(manager, session, 'user_inactive', now);
        return { kind: 'invalid' } as const;
      }

      await manager.update(RefreshTokenEntity, { id: stored.id }, { usedAt: now });
      await manager.update(AuthSessionEntity, { id: session.id }, { lastUsedAt: now });
      return { kind: 'ok', pair: await this.issuePair(manager, session, user.id, now) } as const;
    });

    if (outcome.kind !== 'ok') {
      throw INVALID_REFRESH();
    }
    return outcome.pair;
  }

  /** Revokes the session that owns the refresh token. Always succeeds silently. */
  async logout(refreshToken: string): Promise<void> {
    const now = this.clock.now();
    await this.dataSource.transaction(async (manager) => {
      const stored = await manager.findOneBy(RefreshTokenEntity, {
        tokenHash: sha256Hex(refreshToken),
      });
      if (!stored) {
        return;
      }
      const session = await manager.findOneBy(AuthSessionEntity, { id: stored.sessionId });
      if (session && !session.revokedAt) {
        await this.revokeSession(manager, session, 'logout', now);
      }
    });
  }

  async activate(activationToken: string, password: string, clientIp: string): Promise<void> {
    await this.limitTokenRedemption(clientIp);
    const now = this.clock.now();
    // Look the token up before hashing: a wrong guess costs no Argon2 work.
    const candidate = await this.dataSource
      .getRepository(UserEntity)
      .findOneBy({ activationTokenHash: sha256Hex(activationToken) });
    if (
      !candidate ||
      candidate.status !== 'pending' ||
      !candidate.activationExpiresAt ||
      candidate.activationExpiresAt <= now
    ) {
      throw INVALID_ACTIVATION();
    }
    const passwordHash = await this.passwords.hash(password);
    const activated = await this.dataSource.transaction(async (manager) => {
      const user = await manager
        .getRepository(UserEntity)
        .createQueryBuilder('user')
        .setLock('pessimistic_write')
        .where('user.activation_token_hash = :hash', { hash: sha256Hex(activationToken) })
        .getOne();
      if (
        !user ||
        user.status !== 'pending' ||
        !user.activationExpiresAt ||
        user.activationExpiresAt <= now
      ) {
        return false;
      }
      await manager.update(
        UserEntity,
        { id: user.id },
        {
          passwordHash,
          status: 'active',
          activationTokenHash: null,
          activationExpiresAt: null,
          // Only a token nobody but the mailbox saw proves the address (ADR 0022).
          emailVerifiedAt: user.activationTokenDisclosed ? user.emailVerifiedAt : now,
          activationTokenDisclosed: false,
        },
      );
      return true;
    });
    if (!activated) {
      throw INVALID_ACTIVATION();
    }
  }

  /**
   * Starts a self-service password reset (ADR 0012). Answers the same for any
   * address: only an active account gets a link, valid 1 hour, which replaces
   * any earlier unused one. Rate limited per address and per network address.
   */
  async requestPasswordReset(email: string, clientIp: string): Promise<void> {
    if (!this.mail.enabled) {
      throw ApiError.conflict('email_disabled', 'Email is not set up on this server');
    }
    const normalized = normalizeEmail(email);
    const window = this.config.LOGIN_RATE_LIMIT_WINDOW_SECONDS;
    const [accountAllowed, ipAllowed] = await Promise.all([
      this.rateLimiter.consume(
        `password-reset:account:${sha256Hex(normalized ?? email)}`,
        RESET_REQUESTS_PER_ACCOUNT,
        window,
      ),
      this.rateLimiter.consume(
        `password-reset:ip:${clientIp}`,
        this.config.LOGIN_RATE_LIMIT_ATTEMPTS * 10,
        window,
      ),
    ]);
    if (!accountAllowed || !ipAllowed) {
      throw ApiError.rateLimited();
    }
    if (!normalized) {
      return;
    }
    const now = this.clock.now();
    await this.dataSource.transaction(async (manager) => {
      const user = await manager
        .getRepository(UserEntity)
        .createQueryBuilder('user')
        .setLock('pessimistic_write')
        .where('user.email_normalized = :email', { email: normalized })
        .getOne();
      if (!user || user.status !== 'active' || !user.passwordHash) {
        return;
      }
      const resetToken = generateSecret();
      const expiresAt = new Date(now.getTime() + PASSWORD_RESET_TTL_SECONDS * 1000);
      await manager.update(
        UserEntity,
        { id: user.id },
        {
          passwordResetTokenHash: sha256Hex(resetToken),
          passwordResetExpiresAt: expiresAt,
          passwordResetViaEmail: true,
        },
      );
      await this.mail.queue(
        manager,
        { userId: user.id, email: user.emailNormalized },
        (publicUrl) =>
          passwordResetEmail({ publicUrl, email: user.emailNormalized, resetToken, expiresAt }),
      );
    });
  }

  /**
   * Sets a new password with a reset token, signs out every session of the
   * account and emails a notice. A wrong, used or expired token gets one answer.
   */
  async completePasswordReset(
    resetToken: string,
    password: string,
    clientIp: string,
  ): Promise<void> {
    await this.limitTokenRedemption(clientIp);
    const now = this.clock.now();
    // Look the token up before hashing: a wrong guess costs no Argon2 work.
    const candidate = await this.dataSource
      .getRepository(UserEntity)
      .findOneBy({ passwordResetTokenHash: sha256Hex(resetToken) });
    if (
      !candidate ||
      candidate.status !== 'active' ||
      !candidate.passwordResetExpiresAt ||
      candidate.passwordResetExpiresAt <= now
    ) {
      throw INVALID_RESET();
    }
    const passwordHash = await this.passwords.hash(password);
    const done = await this.dataSource.transaction(async (manager) => {
      const user = await manager
        .getRepository(UserEntity)
        .createQueryBuilder('user')
        .setLock('pessimistic_write')
        .where('user.password_reset_token_hash = :hash', { hash: sha256Hex(resetToken) })
        .getOne();
      if (
        !user ||
        user.status !== 'active' ||
        !user.passwordResetExpiresAt ||
        user.passwordResetExpiresAt <= now
      ) {
        return false;
      }
      await manager.update(
        UserEntity,
        { id: user.id },
        {
          passwordHash,
          passwordResetTokenHash: null,
          passwordResetExpiresAt: null,
          passwordResetViaEmail: false,
          // An emailed reset token proves the mailbox (ADR 0022); one an
          // administrator issued does not.
          emailVerifiedAt: user.passwordResetViaEmail
            ? (user.emailVerifiedAt ?? now)
            : user.emailVerifiedAt,
        },
      );
      await manager
        .createQueryBuilder()
        .update(AuthSessionEntity)
        .set({ revokedAt: now, revokeReason: 'password_reset' })
        .where('user_id = :userId AND revoked_at IS NULL', { userId: user.id })
        .execute();
      await this.mail.queue(
        manager,
        { userId: user.id, email: user.emailNormalized },
        (publicUrl) =>
          passwordChangedEmail({
            publicUrl,
            email: user.emailNormalized,
            changedAt: now,
            how: 'reset',
          }),
      );
      return true;
    });
    if (!done) {
      throw INVALID_RESET();
    }
  }

  /**
   * Bounds unauthenticated activation and reset completion per network
   * address, like password-reset requests. The token check itself stays the
   * only authority; this only slows guessing and hashing load.
   */
  private async limitTokenRedemption(clientIp: string): Promise<void> {
    const allowed = await this.rateLimiter.consume(
      `token-redemption:ip:${clientIp}`,
      this.config.LOGIN_RATE_LIMIT_ATTEMPTS * 10,
      this.config.LOGIN_RATE_LIMIT_WINDOW_SECONDS,
    );
    if (!allowed) {
      throw ApiError.rateLimited();
    }
  }

  /** Resolves a bearer access token to a principal bound to a live session. */
  async authenticate(accessToken: string): Promise<UserPrincipal | null> {
    const claims = await this.accessTokens.verify(accessToken);
    if (!claims) {
      return null;
    }
    const row: unknown = await this.dataSource.query(
      `SELECT 1 FROM auth_sessions s
         JOIN users u ON u.id = s.user_id
        WHERE s.id = $1 AND s.user_id = $2
          AND s.revoked_at IS NULL AND s.expires_at > $3
          AND u.status = 'active'`,
      [claims.sessionId, claims.userId, this.clock.now()],
    );
    if (!Array.isArray(row) || row.length !== 1) {
      return null;
    }
    return { kind: 'user', userId: claims.userId, sessionId: claims.sessionId };
  }

  private async issuePair(
    manager: EntityManager,
    session: AuthSessionEntity,
    userId: string,
    now: Date,
  ): Promise<TokenPair> {
    const refreshToken = generateSecret();
    const refreshExpiresAt = new Date(
      Math.min(
        now.getTime() + this.config.REFRESH_TOKEN_TTL_SECONDS * 1000,
        session.expiresAt.getTime(),
      ),
    );
    await manager.insert(RefreshTokenEntity, {
      sessionId: session.id,
      tokenHash: sha256Hex(refreshToken),
      expiresAt: refreshExpiresAt,
      usedAt: null,
    });
    const access = await this.accessTokens.issue({ userId, sessionId: session.id }, now);
    return {
      tokenType: 'Bearer',
      accessToken: access.token,
      accessTokenExpiresAt: access.expiresAt.toISOString(),
      refreshToken,
      refreshTokenExpiresAt: refreshExpiresAt.toISOString(),
    };
  }

  private async revokeSession(
    manager: EntityManager,
    session: AuthSessionEntity,
    reason: string,
    now: Date,
  ): Promise<void> {
    await manager.update(
      AuthSessionEntity,
      { id: session.id },
      { revokedAt: now, revokeReason: reason },
    );
  }
}
