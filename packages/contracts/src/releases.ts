import { z } from 'zod';

export const PlatformSchema = z.enum(['windows', 'macos', 'linux']);
export const ArchSchema = z.enum(['x86_64', 'aarch64']);
export const PackageTypeSchema = z.enum([
  'msi',
  'msix',
  'nsis',
  'dmg',
  'pkg',
  'app-tar-gz',
  'appimage',
  'deb',
  'rpm',
  'tar-gz',
  'zip',
]);
export const ReleaseStatusSchema = z.enum(['draft', 'published', 'revoked']);
export const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/, 'must be lowercase hex SHA-256');
const Base64Url = (length: number) =>
  z
    .string()
    .length(length)
    .regex(/^[A-Za-z0-9_-]+$/, 'must be unpadded base64url');

// Signing keys ---------------------------------------------------------------

/** `release` keys sign manifests; `freshness` keys sign channel heads (ADR 0021). */
export const SigningKeyPurposeSchema = z.enum(['release', 'freshness']);
export type SigningKeyPurpose = z.infer<typeof SigningKeyPurposeSchema>;

export const SigningKeySchema = z.object({
  id: z.uuid(),
  applicationId: z.uuid(),
  keyId: z.string(),
  name: z.string(),
  publicKey: z.string(),
  status: z.enum(['active', 'revoked']),
  purpose: SigningKeyPurposeSchema,
  createdAt: z.iso.datetime(),
  revokedAt: z.iso.datetime().nullable(),
});
export type SigningKey = z.infer<typeof SigningKeySchema>;

export const CreateSigningKeyRequestSchema = z.object({
  name: z.string().trim().min(1).max(200),
  /** Raw 32-byte Ed25519 public key, unpadded base64url. */
  publicKey: Base64Url(43),
  /** Fixed at registration. */
  purpose: SigningKeyPurposeSchema.default('release'),
});
export type CreateSigningKeyRequest = z.infer<typeof CreateSigningKeyRequestSchema>;

// Releases and artifacts -----------------------------------------------------

/**
 * `pending` until finalize is requested; `verifying` while the worker copies
 * and hashes the upload; then `finalized`, or `rejected` with a
 * `failureReason` (ADR 0015). A rejected artifact can be uploaded and
 * finalized again.
 */
export const ArtifactStatusSchema = z.enum(['pending', 'verifying', 'finalized', 'rejected']);
export type ArtifactStatus = z.infer<typeof ArtifactStatusSchema>;

export const ArtifactSchema = z.object({
  id: z.uuid(),
  releaseId: z.uuid(),
  platform: PlatformSchema,
  arch: ArchSchema,
  packageType: PackageTypeSchema,
  status: ArtifactStatusSchema,
  declaredSize: z.number().int(),
  declaredSha256: z.string(),
  size: z.number().int().nullable(),
  sha256: z.string().nullable(),
  failureReason: z.string().nullable(),
  createdAt: z.iso.datetime(),
  finalizedAt: z.iso.datetime().nullable(),
  /** When finalize was requested; set only while verifying. */
  verificationRequestedAt: z.iso.datetime().nullable(),
});
export type Artifact = z.infer<typeof ArtifactSchema>;

export const SignedManifestSchema = z.object({
  /** Exact signed manifest bytes, unpadded base64url. */
  manifest: z.string(),
  signature: z.string(),
  keyId: z.string(),
  manifestDigest: z.string(),
});
export type SignedManifest = z.infer<typeof SignedManifestSchema>;

export const ReleaseSchema = z.object({
  id: z.uuid(),
  applicationId: z.uuid(),
  version: z.string(),
  status: ReleaseStatusSchema,
  notes: z.string(),
  /** SHA-256 of the notes, for `expectedNotesSha256` of an edit. */
  notesSha256: Sha256HexSchema,
  createdAt: z.iso.datetime(),
  publishedAt: z.iso.datetime().nullable(),
  revokedAt: z.iso.datetime().nullable(),
  revokeReason: z.string().nullable(),
  signedManifest: SignedManifestSchema.nullable(),
  artifacts: z.array(ArtifactSchema),
});
export type Release = z.infer<typeof ReleaseSchema>;

export const MAX_RELEASE_NOTES_LENGTH = 20_000;
export const ReleaseNotesSchema = z.string().max(MAX_RELEASE_NOTES_LENGTH);

export const CreateReleaseRequestSchema = z.object({
  version: z.string().min(1).max(128),
  notes: ReleaseNotesSchema.default(''),
});
export type CreateReleaseRequest = z.infer<typeof CreateReleaseRequestSchema>;

export const UpdateReleaseRequestSchema = z.object({
  notes: ReleaseNotesSchema,
  /**
   * `notesSha256` of the notes the edit started from. When others were saved
   * since, the answer is 409 `notes_changed`, with them in `details`, and
   * nothing is overwritten. Without it the last one to save wins.
   */
  expectedNotesSha256: Sha256HexSchema.optional(),
});
export type UpdateReleaseRequest = z.infer<typeof UpdateReleaseRequestSchema>;

/** `details` of 409 `notes_changed`: what is saved now. */
export const NotesChangedDetailsSchema = z.object({
  notes: z.string(),
  notesSha256: Sha256HexSchema,
});
export type NotesChangedDetails = z.infer<typeof NotesChangedDetailsSchema>;

export const PrepareArtifactUploadRequestSchema = z.object({
  platform: PlatformSchema,
  arch: ArchSchema,
  packageType: PackageTypeSchema,
  size: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  sha256: Sha256HexSchema,
});
export type PrepareArtifactUploadRequest = z.infer<typeof PrepareArtifactUploadRequestSchema>;

export const PrepareArtifactUploadResponseSchema = z.object({
  artifact: ArtifactSchema,
  upload: z.object({
    method: z.literal('PUT'),
    url: z.string(),
    headers: z.record(z.string(), z.string()),
    expiresAt: z.iso.datetime(),
  }),
});
export type PrepareArtifactUploadResponse = z.infer<typeof PrepareArtifactUploadResponseSchema>;

export const PublishReleaseRequestSchema = z.object({
  /** Up to 32 KiB of manifest bytes, unpadded base64url. */
  manifest: z
    .string()
    .min(1)
    .max(43691)
    .regex(/^[A-Za-z0-9_-]+$/, 'must be unpadded base64url'),
  signature: Base64Url(86),
  keyId: z.string().regex(/^[0-9a-f]{32}$/, 'must be a 32-character lowercase hex key id'),
});
export type PublishReleaseRequest = z.infer<typeof PublishReleaseRequestSchema>;

export const RevokeReleaseRequestSchema = z.object({
  reason: z.string().trim().min(1).max(500),
});
export type RevokeReleaseRequest = z.infer<typeof RevokeReleaseRequestSchema>;

// Channels -------------------------------------------------------------------

export const ChannelReleaseSchema = z.object({
  channelId: z.uuid(),
  releaseId: z.uuid(),
  version: z.string(),
  releaseStatus: ReleaseStatusSchema,
  promotedAt: z.iso.datetime(),
  withdrawnAt: z.iso.datetime().nullable(),
  /** Whether the release may be offered at all (published and not withdrawn). */
  offerable: z.boolean(),
});
export type ChannelRelease = z.infer<typeof ChannelReleaseSchema>;

export const PromoteReleaseRequestSchema = z.object({
  releaseId: z.uuid(),
});
export type PromoteReleaseRequest = z.infer<typeof PromoteReleaseRequestSchema>;
