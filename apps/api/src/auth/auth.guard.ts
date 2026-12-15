import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApiError } from '../common/api-error';
import { IS_PUBLIC } from '../common/public.decorator';
import { getRequestContext, type ContextRequest } from '../common/request-context';
import { ApiKeysService } from '../api-keys/api-keys.service';
import { InstallationsService } from '../installations/installations.service';
import { AuthService } from './auth.service';

const BEARER = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/;

/**
 * Global guard: every route requires either a valid access token bound to a
 * live session, a valid CI API key (`shm_…`) or an installation credential
 * (`smi_…`), unless it is marked
 * `@Public()`. Routes then decide which principal kinds they accept.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly auth: AuthService,
    private readonly apiKeys: ApiKeysService,
    private readonly installations: InstallationsService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean | undefined>(IS_PUBLIC, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) {
      return true;
    }

    const request = context.switchToHttp().getRequest<ContextRequest>();
    const match = BEARER.exec(request.header('authorization') ?? '');
    const token = match?.[1];
    if (!token) {
      throw ApiError.unauthorized();
    }
    if (token.startsWith('smi_')) {
      const installation = await this.installations.authenticate(token);
      if (!installation) {
        throw ApiError.unauthorized(
          'invalid_installation_credential',
          'Installation credential is invalid',
        );
      }
      getRequestContext(request).principal = installation;
      return true;
    }
    if (token.startsWith('shm_')) {
      const apiKey = await this.apiKeys.verify(token);
      if (!apiKey) {
        throw ApiError.unauthorized('invalid_api_key', 'API key is invalid, expired or revoked');
      }
      getRequestContext(request).principal = apiKey;
      return true;
    }
    const principal = await this.auth.authenticate(token);
    if (!principal) {
      throw ApiError.unauthorized('invalid_access_token', 'Access token is invalid or expired');
    }
    getRequestContext(request).principal = principal;
    return true;
  }
}
