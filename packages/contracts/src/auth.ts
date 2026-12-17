import { z } from 'zod';

/** Upper bound keeps Argon2 hashing cost bounded for hostile input. */
export const PasswordSchema = z
  .string()
  .min(12, 'must be at least 12 characters')
  .max(256, 'must be at most 256 characters');

export const LoginRequestSchema = z.object({
  email: z.string().min(3).max(254),
  password: z.string().min(1).max(256),
});
export type LoginRequest = z.infer<typeof LoginRequestSchema>;

export const RefreshRequestSchema = z.object({
  refreshToken: z.string().min(1).max(512),
});
export type RefreshRequest = z.infer<typeof RefreshRequestSchema>;

export const LogoutRequestSchema = RefreshRequestSchema;
export type LogoutRequest = z.infer<typeof LogoutRequestSchema>;

export const ActivateAccountRequestSchema = z.object({
  activationToken: z.string().min(1).max(512),
  password: PasswordSchema,
});
export type ActivateAccountRequest = z.infer<typeof ActivateAccountRequestSchema>;

/** Asks for a password-reset email (ADR 0012); answered 202 for any address. */
export const PasswordResetRequestSchema = z.object({
  email: z.string().min(3).max(254),
});
export type PasswordResetRequest = z.infer<typeof PasswordResetRequestSchema>;

/** Sets a new password with the one-time token from a password-reset email. */
export const PasswordResetCompleteSchema = z.object({
  resetToken: z.string().min(1).max(512),
  password: PasswordSchema,
});
export type PasswordResetComplete = z.infer<typeof PasswordResetCompleteSchema>;

/** What a signed-out dashboard may know about this server. */
export const InstanceInfoSchema = z.object({
  /** Whether Shipmap sends email: invitations and password resets (ADR 0012). */
  emailEnabled: z.boolean(),
});
export type InstanceInfo = z.infer<typeof InstanceInfoSchema>;

export const TokenPairSchema = z.object({
  tokenType: z.literal('Bearer'),
  accessToken: z.string(),
  accessTokenExpiresAt: z.iso.datetime(),
  refreshToken: z.string(),
  refreshTokenExpiresAt: z.iso.datetime(),
});
export type TokenPair = z.infer<typeof TokenPairSchema>;

export const ChangePasswordRequestSchema = z.object({
  currentPassword: z.string().min(1).max(256),
  newPassword: PasswordSchema,
});
export type ChangePasswordRequest = z.infer<typeof ChangePasswordRequestSchema>;

/** Result of an operation that signs the caller out of their other sessions. */
export const RevokedSessionsResponseSchema = z.object({
  revokedSessions: z.number().int().nonnegative(),
});
export type RevokedSessionsResponse = z.infer<typeof RevokedSessionsResponseSchema>;
