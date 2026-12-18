import { z } from 'zod';
import { PageQuerySchema } from './pagination';
import { AuditEntrySchema, RoleSchema } from './tenancy';

// Own sessions (ADR 0018) -----------------------------------------------------

/**
 * One live sign-in of the caller. The User-Agent is the one sent at sign-in
 * (for a device label); Shipmap stores no network address for sessions.
 */
export const AuthSessionSchema = z.object({
  id: z.uuid(),
  createdAt: z.iso.datetime(),
  /** Last sign-in or token refresh. */
  lastUsedAt: z.iso.datetime().nullable(),
  expiresAt: z.iso.datetime(),
  /** User-Agent sent at sign-in, at most 512 characters; null if none was sent. */
  userAgent: z.string().nullable(),
  /** Whether this is the session of the request's own access token. */
  current: z.boolean(),
});
export type AuthSession = z.infer<typeof AuthSessionSchema>;

export const AuthSessionListSchema = z.object({
  items: z.array(AuthSessionSchema),
});
export type AuthSessionList = z.infer<typeof AuthSessionListSchema>;

// Instance administration (ADR 0018) -----------------------------------------

export const AccountStatusSchema = z.enum(['pending', 'active', 'disabled']);
export type AccountStatus = z.infer<typeof AccountStatusSchema>;

/** An account as an instance administrator sees it. */
export const AdminUserSchema = z.object({
  id: z.uuid(),
  email: z.string(),
  displayName: z.string(),
  status: AccountStatusSchema,
  instanceAdmin: z.boolean(),
  createdAt: z.iso.datetime(),
  disabledAt: z.iso.datetime().nullable(),
  /**
   * Whether control of the address was shown (ADR 0022). Another
   * organization can add an unproven account only while it is pending with a
   * token nobody but the mailbox has seen.
   */
  emailVerified: z.boolean(),
});
export type AdminUser = z.infer<typeof AdminUserSchema>;

/** A row of the account list: the account, where it belongs and its last sign-in. */
export const AdminUserSummarySchema = AdminUserSchema.extend({
  memberships: z.array(
    z.object({
      organizationId: z.uuid(),
      organizationSlug: z.string(),
      organizationName: z.string(),
      role: RoleSchema,
    }),
  ),
  /** Start of the newest session, revoked or not; null if never signed in. */
  lastSignInAt: z.iso.datetime().nullable(),
});
export type AdminUserSummary = z.infer<typeof AdminUserSummarySchema>;

export const AdminUserDetailSchema = AdminUserSummarySchema.extend({
  /** Sessions that are neither revoked nor expired. */
  activeSessions: z.number().int().nonnegative(),
});
export type AdminUserDetail = z.infer<typeof AdminUserDetailSchema>;

/** Filters for the account list; combined with AND. */
export const AdminUserQuerySchema = PageQuerySchema.extend({
  /** Case-insensitive part of the email address or display name. */
  q: z.string().trim().min(1).max(254).optional(),
  status: AccountStatusSchema.optional(),
  instanceAdmin: z.enum(['true', 'false']).optional(),
});
export type AdminUserQuery = z.infer<typeof AdminUserQuerySchema>;

/** Result of disabling an account. */
export const DisableUserResponseSchema = z.object({
  user: AdminUserSchema,
  /** Sessions that were still live and are now revoked. */
  revokedSessions: z.number().int().nonnegative(),
});
export type DisableUserResponse = z.infer<typeof DisableUserResponseSchema>;

/**
 * A one-time password-reset token an instance administrator hands to the
 * account holder out of band. Shown once; only its hash is stored.
 */
export const AdminPasswordResetResponseSchema = z.object({
  resetToken: z.string(),
  /** `PUBLIC_URL/reset-password#token=…` when PUBLIC_URL is set, else null. */
  resetUrl: z.string().nullable(),
  expiresAt: z.iso.datetime(),
});
export type AdminPasswordResetResponse = z.infer<typeof AdminPasswordResetResponseSchema>;

/** `details` of the 409 `sole_owner` error: organizations needing another owner first. */
export const SoleOwnerDetailsSchema = z.object({
  organizations: z.array(z.object({ id: z.uuid(), slug: z.string(), name: z.string() })),
});
export type SoleOwnerDetails = z.infer<typeof SoleOwnerDetailsSchema>;

/**
 * An entry of the instance audit log: instance-level actions (no
 * organization) and the history of organizations that were deleted (ADR
 * 0019), which no organization member can read any more.
 */
export const AdminAuditEntrySchema = AuditEntrySchema.extend({
  /** Null for instance-level actions; the deleted organization's id otherwise. */
  organizationId: z.uuid().nullable(),
});
export type AdminAuditEntry = z.infer<typeof AdminAuditEntrySchema>;
