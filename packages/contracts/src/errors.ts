import { z } from 'zod';

/**
 * Standard error envelope used by every `/v1` endpoint.
 */
export const ErrorResponseSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  requestId: z.string().min(1),
  details: z.unknown().optional(),
});
export type ErrorResponse = z.infer<typeof ErrorResponseSchema>;
