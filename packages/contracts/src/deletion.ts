import { z } from 'zod';

// Deleting channels, applications and organizations (ADR 0019) ---------------

/** `?confirm=<slug>`: the slug of the resource being deleted, exactly. */
export const DeleteConfirmationQuerySchema = z.object({
  confirm: z.string().min(1).max(63),
});
export type DeleteConfirmationQuery = z.infer<typeof DeleteConfirmationQuerySchema>;

const count = z.number().int().nonnegative();

/**
 * Objects removed from the artifact bucket after the database commit.
 * Failures are left for `storage:gc`, which removes them after its grace period.
 */
export const StoragePurgeResultSchema = z.object({
  objectsDeleted: count,
  bytesDeleted: count,
  objectsFailed: count,
  /** False when listing or any delete failed: leftovers wait for `storage:gc`. */
  complete: z.boolean(),
});
export type StoragePurgeResult = z.infer<typeof StoragePurgeResultSchema>;

export const ChannelDeletionSchema = z.object({
  id: z.uuid(),
  slug: z.string(),
  /** Installations moved to the application's default channel. */
  installationsMoved: count,
  movedToChannelId: z.uuid(),
  rolloutsDeleted: count,
  promotionsDeleted: count,
  incomingWebhooksDeleted: count,
});
export type ChannelDeletion = z.infer<typeof ChannelDeletionSchema>;

export const ApplicationRemovedCountsSchema = z.object({
  channels: count,
  releases: count,
  artifacts: count,
  rollouts: count,
  installations: count,
  signingKeys: count,
  apiKeys: count,
  webhooks: count,
  incomingWebhooks: count,
});
export type ApplicationRemovedCounts = z.infer<typeof ApplicationRemovedCountsSchema>;

export const ApplicationDeletionSchema = z.object({
  id: z.uuid(),
  slug: z.string(),
  removed: ApplicationRemovedCountsSchema,
  storage: StoragePurgeResultSchema,
});
export type ApplicationDeletion = z.infer<typeof ApplicationDeletionSchema>;

export const OrganizationDeletionSchema = z.object({
  id: z.uuid(),
  slug: z.string(),
  applications: z.array(ApplicationDeletionSchema),
  membershipsRemoved: count,
});
export type OrganizationDeletion = z.infer<typeof OrganizationDeletionSchema>;
