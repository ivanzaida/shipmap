import { z } from 'zod';
import { HeadEnvelopeSchema } from './heads';
import {
  ArchSchema,
  PackageTypeSchema,
  PlatformSchema,
  ReleaseNotesSchema,
  Sha256HexSchema,
} from './releases';

const VersionText = z.string().min(1).max(128);
const SdkVersion = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[\x20-\x7e]+$/, 'must be printable ASCII');

// Registration ---------------------------------------------------------------

export const RegisterInstallationRequestSchema = z.object({
  /** The public application identifier; safe to embed, never an admin secret. */
  applicationId: z.uuid(),
  platform: PlatformSchema,
  arch: ArchSchema,
  packageType: PackageTypeSchema,
  currentVersion: VersionText,
  sdkVersion: SdkVersion.optional(),
  /**
   * Slug of a public channel to join; omitted means the default channel, or
   * the enrollment token's channel when a token is sent.
   */
  channel: z.string().min(2).max(63).optional(),
  /** Enrollment token (`sme_…`) that places the installation in a private channel (ADR 0016). */
  enrollmentToken: z.string().min(1).max(128).optional(),
});
export type RegisterInstallationRequest = z.infer<typeof RegisterInstallationRequestSchema>;

export const RegisterInstallationResponseSchema = z.object({
  installationId: z.uuid(),
  /** Installation credential (`smi_…`). Shown once; store it in app-scoped storage. */
  credential: z.string(),
  channel: z.object({ id: z.uuid(), slug: z.string() }),
});
export type RegisterInstallationResponse = z.infer<typeof RegisterInstallationResponseSchema>;

// Update check ---------------------------------------------------------------

export const UpdateCheckRequestSchema = z.object({
  currentVersion: VersionText,
  sdkVersion: SdkVersion.optional(),
  /** Optional; when present must equal the registered target. */
  platform: PlatformSchema.optional(),
  arch: ArchSchema.optional(),
  packageType: PackageTypeSchema.optional(),
});
export type UpdateCheckRequest = z.infer<typeof UpdateCheckRequestSchema>;

export const MAX_OFFER_HISTORY = 50;

export const UpdateOfferSchema = z.object({
  status: z.literal('update_available'),
  releaseId: z.uuid(),
  rolloutId: z.uuid().nullable(),
  version: z.string(),
  /** Exact signed manifest bytes (ADR 0009), unpadded base64url. */
  manifest: z.string(),
  signature: z.string(),
  keyId: z.string(),
  artifact: z.object({
    platform: PlatformSchema,
    arch: ArchSchema,
    packageType: PackageTypeSchema,
    size: z.number().int(),
    sha256: Sha256HexSchema,
  }),
  downloadUrl: z.string(),
  downloadUrlExpiresAt: z.iso.datetime(),
  /** The installation runs a revoked release; this offer is the recovery. */
  currentReleaseRevoked: z.boolean(),
  /**
   * The release's notes as the publisher wrote them (Markdown by convention),
   * empty without any. The manifest signature does not cover them (ADR 0025).
   */
  notes: ReleaseNotesSchema,
  publishedAt: z.iso.datetime(),
  history: z
    .array(
      z.object({ version: z.string(), publishedAt: z.iso.datetime(), notes: ReleaseNotesSchema }),
    )
    .max(MAX_OFFER_HISTORY),
  historyTruncated: z.boolean(),
  /** The channel's current signed head, in every status once one exists (ADR 0021). */
  head: HeadEnvelopeSchema.optional(),
});
export type UpdateOffer = z.infer<typeof UpdateOfferSchema>;

const head = { head: HeadEnvelopeSchema.optional() };

export const UpdateCheckResponseSchema = z.discriminatedUnion('status', [
  UpdateOfferSchema,
  z.object({ status: z.literal('up_to_date'), ...head }),
  z.object({ status: z.literal('no_eligible_update'), ...head }),
  z.object({ status: z.literal('unsupported_target'), ...head }),
  z.object({ status: z.literal('current_release_revoked'), ...head }),
]);
export type UpdateCheckResponse = z.infer<typeof UpdateCheckResponseSchema>;

export const AuthorizeUpdateRequestSchema = z.object({
  releaseId: z.uuid(),
});
export type AuthorizeUpdateRequest = z.infer<typeof AuthorizeUpdateRequestSchema>;

export const AuthorizeUpdateResponseSchema = z.discriminatedUnion('authorized', [
  z.object({
    authorized: z.literal(true),
    releaseId: z.uuid(),
    downloadUrl: z.string(),
    downloadUrlExpiresAt: z.iso.datetime(),
  }),
  z.object({
    authorized: z.literal(false),
    /** What an update check would return now instead of this release. */
    reason: z.enum([
      'superseded',
      'up_to_date',
      'no_eligible_update',
      'unsupported_target',
      'current_release_revoked',
    ]),
  }),
]);
export type AuthorizeUpdateResponse = z.infer<typeof AuthorizeUpdateResponseSchema>;
