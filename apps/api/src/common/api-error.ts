import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * An error that maps directly to the standard `{code,message,requestId,details}`
 * envelope. Messages must never contain credentials or secrets.
 */
export class ApiError extends HttpException {
  constructor(
    status: HttpStatus,
    readonly code: string,
    message: string,
    readonly details?: unknown,
    /** Sent as `Retry-After` (seconds) with 429 responses. */
    readonly retryAfterSeconds?: number,
  ) {
    super(message, status);
  }

  static validation(details: unknown): ApiError {
    return new ApiError(
      HttpStatus.BAD_REQUEST,
      'validation_failed',
      'Request validation failed',
      details,
    );
  }

  static unauthorized(code = 'unauthorized', message = 'Authentication required'): ApiError {
    return new ApiError(HttpStatus.UNAUTHORIZED, code, message);
  }

  /** Used both for missing resources and for resources in another tenant. */
  static notFound(resource: string): ApiError {
    return new ApiError(HttpStatus.NOT_FOUND, 'not_found', `${resource} not found`);
  }

  static forbidden(code = 'forbidden', message = 'Insufficient permission'): ApiError {
    return new ApiError(HttpStatus.FORBIDDEN, code, message);
  }

  static conflict(code: string, message: string, details?: unknown): ApiError {
    return new ApiError(HttpStatus.CONFLICT, code, message, details);
  }

  /** Well-formed request that fails a domain rule (e.g. a bad signature). */
  static unprocessable(code: string, message: string, details?: unknown): ApiError {
    return new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, code, message, details);
  }

  static rateLimited(
    code = 'rate_limited',
    message = 'Too many attempts',
    retryAfterSeconds?: number,
  ): ApiError {
    return new ApiError(HttpStatus.TOO_MANY_REQUESTS, code, message, undefined, retryAfterSeconds);
  }
}
