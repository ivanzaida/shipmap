import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import { ApiError } from '../common/api-error';
import { getRequestContext, type ContextRequest } from '../common/request-context';
import type { AdminPrincipal, InstallationPrincipal, Principal, UserPrincipal } from './principal';

export interface Actor {
  principal: UserPrincipal;
  requestId: string;
}

export interface Caller {
  principal: AdminPrincipal;
  requestId: string;
}

export interface ClientCaller {
  principal: InstallationPrincipal;
  requestId: string;
}

function principalFrom(context: ExecutionContext): { principal: Principal; requestId: string } {
  const request = context.switchToHttp().getRequest<ContextRequest>();
  const { principal, requestId } = getRequestContext(request);
  if (!principal) {
    throw new Error('Principal decorator used on a public route');
  }
  return { principal, requestId };
}

/**
 * The authenticated human caller. Administrative routes (organizations,
 * members, applications, credentials, signing keys) reject other principals.
 */
export const CurrentActor = createParamDecorator((_data: unknown, context: ExecutionContext) => {
  const { principal, requestId } = principalFrom(context);
  if (principal.kind !== 'user') {
    throw ApiError.forbidden('user_credentials_required', 'This route requires a user session');
  }
  const actor: Actor = { principal, requestId };
  return actor;
});

/** A user or a CI API key; release routes authorize both. Installations are rejected. */
export const CurrentCaller = createParamDecorator((_data: unknown, context: ExecutionContext) => {
  const { principal, requestId } = principalFrom(context);
  if (principal.kind === 'installation') {
    throw ApiError.forbidden(
      'user_credentials_required',
      'This route requires a user session or API key',
    );
  }
  const caller: Caller = { principal, requestId };
  return caller;
});

/** A registered installation; only client protocol routes accept it. */
export const CurrentInstallation = createParamDecorator(
  (_data: unknown, context: ExecutionContext) => {
    const { principal, requestId } = principalFrom(context);
    if (principal.kind !== 'installation') {
      throw ApiError.forbidden(
        'installation_credentials_required',
        'This route requires an installation credential',
      );
    }
    const caller: ClientCaller = { principal, requestId };
    return caller;
  },
);
