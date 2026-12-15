import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import { getRequestContext, type ContextRequest } from '../common/request-context';
import type { UserPrincipal } from './principal';

export interface Actor {
  principal: UserPrincipal;
  requestId: string;
}

/**
 * The authenticated human caller plus the request ID for audit records.
 * Administrative routes accept only user principals.
 */
export const CurrentActor = createParamDecorator((_data: unknown, context: ExecutionContext) => {
  const request = context.switchToHttp().getRequest<ContextRequest>();
  const { principal, requestId } = getRequestContext(request);
  if (principal?.kind !== 'user') {
    throw new Error('CurrentActor used on a route without a user principal');
  }
  const actor: Actor = { principal, requestId };
  return actor;
});
