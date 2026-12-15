import { ParseUUIDPipe } from '@nestjs/common';
import { ApiError } from './api-error';

/** Validates a UUID route parameter, failing with the standard 400 envelope. */
export function uuidParam(name: string): ParseUUIDPipe {
  return new ParseUUIDPipe({
    exceptionFactory: () => ApiError.validation([{ path: name, message: 'must be a UUID' }]),
  });
}
