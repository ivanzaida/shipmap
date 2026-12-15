import type { Request } from 'express';
import type { Principal } from '../auth/principal';

export interface RequestContext {
  requestId: string;
  principal?: Principal;
}

export type ContextRequest = Request & { shipmap?: RequestContext };

export function getRequestContext(request: ContextRequest): RequestContext {
  if (!request.shipmap) {
    throw new Error('Request context missing: request-id middleware did not run');
  }
  return request.shipmap;
}
