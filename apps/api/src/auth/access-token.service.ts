import { Inject, Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { z } from 'zod';
import type { ApiEnv } from '../config/env';
import { API_CONFIG } from '../providers';

const ISSUER = 'shipmap';
const AUDIENCE = 'shipmap-api';

const AccessClaimsSchema = z.object({
  sub: z.uuid(),
  sid: z.uuid(),
  typ: z.literal('access'),
});

export interface AccessTokenClaims {
  userId: string;
  sessionId: string;
}

/** Short-lived HS256 access tokens. Session revocation is checked per request. */
@Injectable()
export class AccessTokenService {
  private readonly jwt: JwtService;
  private readonly ttlSeconds: number;

  constructor(@Inject(API_CONFIG) config: ApiEnv) {
    this.jwt = new JwtService({ secret: config.JWT_ACCESS_SECRET });
    this.ttlSeconds = config.ACCESS_TOKEN_TTL_SECONDS;
  }

  async issue(claims: AccessTokenClaims, now: Date): Promise<{ token: string; expiresAt: Date }> {
    const issuedAt = Math.floor(now.getTime() / 1000);
    const expiresAtSeconds = issuedAt + this.ttlSeconds;
    const token = await this.jwt.signAsync(
      { sub: claims.userId, sid: claims.sessionId, typ: 'access', iat: issuedAt },
      {
        algorithm: 'HS256',
        issuer: ISSUER,
        audience: AUDIENCE,
        expiresIn: this.ttlSeconds,
      },
    );
    return { token, expiresAt: new Date(expiresAtSeconds * 1000) };
  }

  /** Returns null for any invalid, expired or malformed token. */
  async verify(token: string): Promise<AccessTokenClaims | null> {
    let payload: unknown;
    try {
      payload = await this.jwt.verifyAsync<object>(token, {
        algorithms: ['HS256'],
        issuer: ISSUER,
        audience: AUDIENCE,
      });
    } catch {
      return null;
    }
    const parsed = AccessClaimsSchema.safeParse(payload);
    if (!parsed.success) {
      return null;
    }
    return { userId: parsed.data.sub, sessionId: parsed.data.sid };
  }
}
