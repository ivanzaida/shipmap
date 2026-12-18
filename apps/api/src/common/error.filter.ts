import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { ErrorResponse } from '@shipmap/contracts';
import type { Response } from 'express';
import { ApiError } from './api-error';
import type { ContextRequest } from './request-context';

const STATUS_CODES: Partial<Record<number, string>> = {
  [HttpStatus.BAD_REQUEST]: 'bad_request',
  [HttpStatus.UNAUTHORIZED]: 'unauthorized',
  [HttpStatus.FORBIDDEN]: 'forbidden',
  [HttpStatus.NOT_FOUND]: 'not_found',
  [HttpStatus.METHOD_NOT_ALLOWED]: 'method_not_allowed',
  [HttpStatus.CONFLICT]: 'conflict',
  [HttpStatus.PAYLOAD_TOO_LARGE]: 'payload_too_large',
  [HttpStatus.UNSUPPORTED_MEDIA_TYPE]: 'unsupported_media_type',
  [HttpStatus.UNPROCESSABLE_ENTITY]: 'unprocessable',
  [HttpStatus.TOO_MANY_REQUESTS]: 'rate_limited',
};

/** Renders every error as the standard envelope. Unknown errors become 500s. */
@Catch()
export class ErrorEnvelopeFilter implements ExceptionFilter {
  private readonly logger = new Logger(ErrorEnvelopeFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const request = http.getRequest<ContextRequest>();
    const response = http.getResponse<Response>();
    const requestId = request.shipmap?.requestId ?? 'unknown';

    let status: number;
    let body: ErrorResponse;
    if (exception instanceof ApiError) {
      status = exception.getStatus();
      body = { code: exception.code, message: exception.message, requestId };
      if (exception.details !== undefined) {
        body.details = exception.details;
      }
      if (exception.retryAfterSeconds !== undefined) {
        response.setHeader(
          'Retry-After',
          String(Math.max(1, Math.ceil(exception.retryAfterSeconds))),
        );
      }
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      body = {
        code: STATUS_CODES[status] ?? (status >= 500 ? 'internal_error' : 'bad_request'),
        message: status >= 500 ? 'Internal server error' : exception.message,
        requestId,
      };
    } else {
      status = HttpStatus.INTERNAL_SERVER_ERROR;
      body = { code: 'internal_error', message: 'Internal server error', requestId };
    }

    if (status >= 500) {
      const name = exception instanceof Error ? exception.name : 'UnknownError';
      const stack = exception instanceof Error ? exception.stack : undefined;
      this.logger.error(`Unhandled ${name} (requestId=${requestId})`, stack);
    }

    response.status(status).json(body);
  }
}
