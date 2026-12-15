import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApiError } from '../common/api-error';
import { IS_PUBLIC } from '../common/public.decorator';
import { getRequestContext, type ContextRequest } from '../common/request-context';
import { AuthService } from './auth.service';

const BEARER = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/;

/**
 * Global guard: every route requires a valid access token bound to a live
 * session unless it is explicitly marked `@Public()`.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly auth: AuthService,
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
    const principal = await this.auth.authenticate(token);
    if (!principal) {
      throw ApiError.unauthorized('invalid_access_token', 'Access token is invalid or expired');
    }
    getRequestContext(request).principal = principal;
    return true;
  }
}
