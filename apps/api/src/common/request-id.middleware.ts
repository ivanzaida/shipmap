import { randomUUID } from 'node:crypto';
import type { NextFunction, Response } from 'express';
import type { ContextRequest } from './request-context';

export const REQUEST_ID_HEADER = 'x-request-id';
const ACCEPTABLE_REQUEST_ID = /^[A-Za-z0-9._:-]{8,128}$/;

/**
 * Assigns every request an ID, reusing a well-formed inbound `X-Request-Id`
 * (e.g. from a reverse proxy) and echoing it on the response.
 */
export function requestIdMiddleware(
  request: ContextRequest,
  response: Response,
  next: NextFunction,
): void {
  const inbound = request.header(REQUEST_ID_HEADER);
  const requestId = inbound && ACCEPTABLE_REQUEST_ID.test(inbound) ? inbound : randomUUID();
  request.shipmap = { requestId };
  response.setHeader('X-Request-Id', requestId);
  next();
}
