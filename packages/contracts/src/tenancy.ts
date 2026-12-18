import { z } from 'zod';
import { PageQuerySchema } from './pagination';

export const RoleSchema = z.enum(['owner', 'admin', 'publisher', 'analyst', 'viewer']);
export type RoleName = z.infer<typeof RoleSchema>;

export const ApiKeyScopeSchema = z.enum(['releases.read', 'releases.write', 'releases.publish']);
export type ApiKeyScopeName = z.infer<typeof ApiKeyScopeSchema>;

export const SlugSchema = z
  .string()
  .min(2)
  .max(63)
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/, 'must be lowercase letters, digits or hyphens');

export const DisplayNameSchema = z.string().trim().min(1).max(200);

// Organizations -------------------------------------------------------------

export const OrganizationSchema = z.object({
  id: z.uuid(),
  slug: z.string(),
  name: z.string(),
  role: RoleSchema,
  createdAt: z.iso.datetime(),
});
export type Organization = z.infer<typeof OrganizationSchema>;

export const CreateOrganizationRequestSchema = z.object({
  slug: SlugSchema,
  name: DisplayNameSchema,
});
export type CreateOrganizationRequest = z.infer<typeof CreateOrganizationRequestSchema>;

export const UpdateOrganizationRequestSchema = z.object({
  name: DisplayNameSchema,
});
export type UpdateOrganizationRequest = z.infer<typeof UpdateOrganizationRequestSchema>;

// Identity ------------------------------------------------------------------

export const MeResponseSchema = z.object({
  user: z.object({
    id: z.uuid(),
    email: z.string(),
    displayName: z.string(),
    /** Instance administrator (ADR 0018); independent of the roles below. */
    instanceAdmin: z.boolean(),
  }),
  memberships: z.array(
    z.object({
      organizationId: z.uuid(),
      organizationSlug: z.string(),
      organizationName: z.string(),
      role: RoleSchema,
    }),
  ),
});
export type MeResponse = z.infer<typeof MeResponseSchema>;

// Members -------------------------------------------------------------------

export const MemberSchema = z.object({
  userId: z.uuid(),
  email: z.string(),
  displayName: z.string(),
  status: z.enum(['pending', 'active', 'disabled']),
  role: RoleSchema,
  createdAt: z.iso.datetime(),
  /** When a pending account's activation token expires; null once active. */
  activationExpiresAt: z.iso.datetime().nullable(),
});
export type Member = z.infer<typeof MemberSchema>;

export const AddMemberRequestSchema = z.object({
  email: z.string().min(3).max(254),
  role: RoleSchema,
  /** Used only when the email has no account yet. */
  displayName: DisplayNameSchema.optional(),
});
export type AddMemberRequest = z.infer<typeof AddMemberRequestSchema>;

export const AddMemberResponseSchema = z.object({
  member: MemberSchema,
  /**
   * Present only when a new pending account was created and email is off:
   * with email on the token goes only to the member's mailbox (ADR 0022).
   * Shown once; deliver it out of band so they can set a password.
   */
  activationToken: z.string().optional(),
  activationExpiresAt: z.iso.datetime().optional(),
  /**
   * Whether an email was queued for the member: an invitation with an
   * activation link for a new account, or a note for an existing active one.
   * False when email is off (ADR 0012).
   */
  emailQueued: z.boolean(),
});
export type AddMemberResponse = z.infer<typeof AddMemberResponseSchema>;

/**
 * A new activation token for a pending member. It replaces the previous one,
 * which stops working. When email is on it goes only to the member's mailbox
 * (ADR 0022) and `activationToken` is absent; otherwise it is shown once here
 * to deliver out of band.
 */
export const ActivationTokenResponseSchema = z.object({
  member: MemberSchema,
  activationToken: z.string().optional(),
  activationExpiresAt: z.iso.datetime(),
  /** Whether a new invitation email was queued; false when email is off. */
  emailQueued: z.boolean(),
});
export type ActivationTokenResponse = z.infer<typeof ActivationTokenResponseSchema>;

export const UpdateMemberRequestSchema = z.object({
  role: RoleSchema,
});
export type UpdateMemberRequest = z.infer<typeof UpdateMemberRequestSchema>;

// Applications and channels ------------------------------------------------

export const ApplicationSchema = z.object({
  id: z.uuid(),
  organizationId: z.uuid(),
  slug: z.string(),
  name: z.string(),
  registrationEnabled: z.boolean(),
  /** Per-application control for update-attempt reporting (ADR 0006). */
  updateReportingEnabled: z.boolean(),
  /** Server-side use of signed channel heads (ADR 0021); clients decide their own policy. */
  freshnessMode: z.enum(['off', 'monitor', 'enforce']),
  defaultChannelId: z.uuid().nullable(),
  createdAt: z.iso.datetime(),
});
export type Application = z.infer<typeof ApplicationSchema>;

export const CreateApplicationRequestSchema = z.object({
  slug: SlugSchema,
  name: DisplayNameSchema,
  registrationEnabled: z.boolean().default(true),
});
export type CreateApplicationRequest = z.infer<typeof CreateApplicationRequestSchema>;

export const UpdateApplicationRequestSchema = z
  .object({
    name: DisplayNameSchema.optional(),
    registrationEnabled: z.boolean().optional(),
    updateReportingEnabled: z.boolean().optional(),
    freshnessMode: z.enum(['off', 'monitor', 'enforce']).optional(),
    defaultChannelId: z.uuid().optional(),
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    message: 'at least one field is required',
  });
export type UpdateApplicationRequest = z.infer<typeof UpdateApplicationRequestSchema>;

export const ChannelVisibilitySchema = z.enum(['public', 'private']);

export const ChannelSchema = z.object({
  id: z.uuid(),
  applicationId: z.uuid(),
  slug: z.string(),
  name: z.string(),
  /** Public channels may be chosen by clients at registration. */
  visibility: ChannelVisibilitySchema,
  createdAt: z.iso.datetime(),
});
export type Channel = z.infer<typeof ChannelSchema>;

export const CreateChannelRequestSchema = z.object({
  slug: SlugSchema,
  name: DisplayNameSchema,
  visibility: ChannelVisibilitySchema.default('private'),
});
export type CreateChannelRequest = z.infer<typeof CreateChannelRequestSchema>;

export const UpdateChannelRequestSchema = z
  .object({
    name: DisplayNameSchema.optional(),
    visibility: ChannelVisibilitySchema.optional(),
  })
  .refine((value) => value.name !== undefined || value.visibility !== undefined, {
    message: 'at least one field is required',
  });
export type UpdateChannelRequest = z.infer<typeof UpdateChannelRequestSchema>;

// API keys ------------------------------------------------------------------

export const ApiKeySchema = z.object({
  id: z.uuid(),
  applicationId: z.uuid(),
  name: z.string(),
  scopes: z.array(ApiKeyScopeSchema),
  expiresAt: z.iso.datetime(),
  createdAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime().nullable(),
  revokedAt: z.iso.datetime().nullable(),
});
export type ApiKey = z.infer<typeof ApiKeySchema>;

export const CreateApiKeyRequestSchema = z.object({
  name: DisplayNameSchema,
  scopes: z
    .array(ApiKeyScopeSchema)
    .min(1)
    .refine((scopes) => new Set(scopes).size === scopes.length, 'scopes must be unique'),
  expiresInDays: z.number().int().min(1).max(365),
});
export type CreateApiKeyRequest = z.infer<typeof CreateApiKeyRequestSchema>;

export const CreateApiKeyResponseSchema = z.object({
  apiKey: ApiKeySchema,
  /** The full secret. Shown once; only its hash is stored. */
  secret: z.string(),
});
export type CreateApiKeyResponse = z.infer<typeof CreateApiKeyResponseSchema>;

// Audit ---------------------------------------------------------------------

export const AuditEntrySchema = z.object({
  id: z.uuid(),
  actorType: z.enum(['user', 'api_key', 'system', 'incoming_webhook']),
  actorId: z.uuid().nullable(),
  /** The application the entry concerns; null for organization-level entries. */
  applicationId: z.uuid().nullable(),
  action: z.string(),
  resourceType: z.string(),
  resourceId: z.uuid().nullable(),
  requestId: z.string().nullable(),
  details: z.record(z.string(), z.unknown()),
  createdAt: z.iso.datetime(),
});
export type AuditEntry = z.infer<typeof AuditEntrySchema>;

/** Audit log filters (all optional, combined with AND). */
export const AuditQuerySchema = PageQuerySchema.extend({
  /**
   * Entries about one application. An application of another organization
   * matches nothing: entries are always scoped to the path's organization.
   */
  applicationId: z.uuid().optional(),
  /** Inclusive start of the time range (ISO 8601 with Z or an offset). */
  from: z.iso.datetime({ offset: true }).optional(),
  /** Exclusive end of the time range (ISO 8601 with Z or an offset). */
  to: z.iso.datetime({ offset: true }).optional(),
  action: z
    .string()
    .regex(/^[a-z_.]{1,100}$/, 'must be an action name such as release.revoked')
    .optional(),
  actorType: z.enum(['user', 'api_key', 'system', 'incoming_webhook']).optional(),
  actorId: z.uuid().optional(),
  resourceType: z
    .string()
    .regex(/^[a-z_]{1,64}$/)
    .optional(),
  resourceId: z.uuid().optional(),
}).refine(
  (query) =>
    query.from === undefined ||
    query.to === undefined ||
    new Date(query.from).getTime() < new Date(query.to).getTime(),
  { path: ['to'], message: 'must be later than from' },
);
export type AuditQuery = z.infer<typeof AuditQuerySchema>;
