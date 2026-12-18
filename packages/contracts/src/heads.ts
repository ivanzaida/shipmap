import { z } from 'zod';
import { ReleaseStatusSchema, Sha256HexSchema } from './releases';

/**
 * Signed, expiring channel heads (`shipmap.head.v1`, ADR 0021). The document
 * bytes are canonical JSON signed by the publisher's `freshness` keys; the
 * server verifies and stores them and never signs.
 */

export const FreshnessModeSchema = z.enum(['off', 'monitor', 'enforce']);
export type FreshnessMode = z.infer<typeof FreshnessModeSchema>;

export const HeadSignatureSchema = z.object({
  keyId: z.string().regex(/^[0-9a-f]{32}$/, 'must be a 32-character lowercase hex key id'),
  /** Ed25519 signature over the exact document bytes, unpadded base64url. */
  signature: z
    .string()
    .length(86)
    .regex(/^[A-Za-z0-9_-]+$/, 'must be unpadded base64url'),
});
export type HeadSignature = z.infer<typeof HeadSignatureSchema>;

/** `{ document, signatures }`: one signature, or two while a freshness key is rotated. */
export const HeadEnvelopeSchema = z.object({
  /** Exact head bytes (at most 16 KiB), unpadded base64url. */
  document: z
    .string()
    .min(1)
    .max(21846)
    .regex(/^[A-Za-z0-9_-]+$/, 'must be unpadded base64url'),
  signatures: z.array(HeadSignatureSchema).min(1).max(2),
});
export type HeadEnvelope = z.infer<typeof HeadEnvelopeSchema>;

export const HeadReleaseSchema = z.object({
  releaseId: z.uuid(),
  version: z.string(),
  manifestSha256: Sha256HexSchema,
});
export type HeadRelease = z.infer<typeof HeadReleaseSchema>;

/** How much validity the current head has left. */
export const HeadFreshnessSchema = z.enum(['fresh', 'expiring', 'expired']);

export const ChannelHeadSchema = z.object({
  id: z.uuid(),
  applicationId: z.uuid(),
  channelId: z.uuid(),
  channel: z.string(),
  sequence: z.number().int(),
  issuedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  documentSha256: Sha256HexSchema,
  keyIds: z.array(z.string()),
  releases: z.array(HeadReleaseSchema),
  freshness: HeadFreshnessSchema,
  createdAt: z.iso.datetime(),
  envelope: HeadEnvelopeSchema,
});
export type ChannelHead = z.infer<typeof ChannelHeadSchema>;

/** A release the server would permit in the channel now. */
export const PermittedReleaseSchema = HeadReleaseSchema;

/** `GET …/channels/{slug}/head`: the current head and how it compares to the server's state. */
export const ChannelHeadStatusSchema = z.object({
  applicationId: z.uuid(),
  channelId: z.uuid(),
  channel: z.string(),
  freshnessMode: FreshnessModeSchema,
  head: ChannelHeadSchema.nullable(),
  /** Published, promoted and not withdrawn now, newest 32 (unsigned server state). */
  permittedReleases: z.array(PermittedReleaseSchema),
  /** The head lists exactly the permitted releases. */
  inSync: z.boolean(),
});
export type ChannelHeadStatus = z.infer<typeof ChannelHeadStatusSchema>;

export const HeadDraftPreviousReleaseSchema = HeadReleaseSchema.extend({
  status: ReleaseStatusSchema.nullable(),
  /** Still published, promoted to the channel and not withdrawn. */
  permitted: z.boolean(),
});

/**
 * `GET …/head-draft`: an unsigned template. Tooling must not trust it: the
 * CLI re-fetches and verifies every listed manifest before signing.
 */
export const HeadDraftSchema = z.object({
  applicationId: z.uuid(),
  channel: z.string(),
  /** The next sequence: one above the stored head, or 1. */
  sequence: z.number().int(),
  releases: z.array(HeadReleaseSchema),
  previous: z
    .object({
      sequence: z.number().int(),
      expiresAt: z.iso.datetime(),
      releases: z.array(HeadDraftPreviousReleaseSchema),
    })
    .nullable(),
});
export type HeadDraft = z.infer<typeof HeadDraftSchema>;

export const PutChannelHeadRequestSchema = HeadEnvelopeSchema;
export type PutChannelHeadRequest = z.infer<typeof PutChannelHeadRequestSchema>;
