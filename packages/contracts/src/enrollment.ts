import { z } from 'zod';
import { PageQuerySchema } from './pagination';
import { DisplayNameSchema } from './tenancy';

// Enrollment tokens (ADR 0016) -------------------------------------------------

export const EnrollmentTokenStatusSchema = z.enum(['active', 'revoked', 'expired', 'used_up']);
export type EnrollmentTokenStatusName = z.infer<typeof EnrollmentTokenStatusSchema>;

export const EnrollmentTokenSchema = z.object({
  id: z.uuid(),
  applicationId: z.uuid(),
  /** The private channel new installations join with this token. */
  channelId: z.uuid(),
  name: z.string(),
  /** Derived from revocation, expiry and uses at response time. */
  status: EnrollmentTokenStatusSchema,
  /** Null means the token never expires. */
  expiresAt: z.iso.datetime().nullable(),
  /** Null means no use limit. */
  maxUses: z.number().int().nullable(),
  useCount: z.number().int(),
  createdByUserId: z.uuid(),
  createdAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime().nullable(),
  revokedAt: z.iso.datetime().nullable(),
});
export type EnrollmentToken = z.infer<typeof EnrollmentTokenSchema>;

export const CreateEnrollmentTokenRequestSchema = z
  .object({
    name: DisplayNameSchema,
    /** Omitted means no expiry. */
    expiresInDays: z.number().int().min(1).max(365).optional(),
    /** Omitted means no use limit. */
    maxUses: z.number().int().min(1).max(1_000_000).optional(),
  })
  .strict();
export type CreateEnrollmentTokenRequest = z.infer<typeof CreateEnrollmentTokenRequestSchema>;

export const CreateEnrollmentTokenResponseSchema = z.object({
  enrollmentToken: EnrollmentTokenSchema,
  /** The full token (`sme_…`). Shown once; only its hash is stored. */
  token: z.string(),
});
export type CreateEnrollmentTokenResponse = z.infer<typeof CreateEnrollmentTokenResponseSchema>;

export const EnrollmentTokenQuerySchema = PageQuerySchema.extend({
  channelId: z.uuid().optional(),
});
export type EnrollmentTokenQuery = z.infer<typeof EnrollmentTokenQuerySchema>;
