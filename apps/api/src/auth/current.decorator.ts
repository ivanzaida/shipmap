import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import { ApiError } from '../common/api-error';
import { getRequestContext, type ContextRequest } from '../common/request-context';
import type { Principal, UserPrincipal } from './principal';

export interface Actor {
  principal: UserPrincipal;
  requestId: string;
}

export interface Caller {
  principal: Principal;
  requestId: string;
}

function callerFrom(context: ExecutionContext): Caller {
  const request = context.switchToHttp().getRequest<ContextRequest>();
  const { principal, requestId } = getRequestContext(request);
  if (!principal) {
    throw new Error('Caller decorator used on a public route');
  }
  return { principal, requestId };
}

/**
 * The authenticated human caller. Administrative routes (organizations,
 * members, applications, credentials, signing keys) reject CI API keys.
 */
export const CurrentActor = createParamDecorator((_data: unknown, context: ExecutionContext) => {
  const caller = callerFrom(context);
  if (caller.principal.kind !== 'user') {
    throw ApiError.forbidden('user_credentials_required', 'This route requires a user session');
  }
  const actor: Actor = { principal: caller.principal, requestId: caller.requestId };
  return actor;
});

/** Either a user or a CI API key; release routes authorize both. */
export const CurrentCaller = createParamDecorator((_data: unknown, context: ExecutionContext) =>
  callerFrom(context),
);
