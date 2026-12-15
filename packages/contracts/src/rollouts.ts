import { z } from 'zod';
import { ArchSchema, PackageTypeSchema, PlatformSchema } from './releases';

export const BpsSchema = z.number().int().min(0).max(10000);
export const RolloutStatusSchema = z.enum([
  'running',
  'paused',
  'completed',
  'cancelled',
  'revoked',
]);

export const RolloutSchema = z.object({
  id: z.uuid(),
  applicationId: z.uuid(),
  channelId: z.uuid(),
  releaseId: z.uuid(),
  version: z.string(),
  baselineReleaseId: z.uuid().nullable(),
  status: RolloutStatusSchema,
  percentageBps: BpsSchema,
  createdAt: z.iso.datetime(),
  pausedAt: z.iso.datetime().nullable(),
  completedAt: z.iso.datetime().nullable(),
  endedAt: z.iso.datetime().nullable(),
  endReason: z.string().nullable(),
});
export type Rollout = z.infer<typeof RolloutSchema>;

export const StartRolloutRequestSchema = z.object({
  releaseId: z.uuid(),
  percentageBps: BpsSchema,
});
export type StartRolloutRequest = z.infer<typeof StartRolloutRequestSchema>;

export const AdvanceRolloutRequestSchema = z.object({
  percentageBps: BpsSchema,
});
export type AdvanceRolloutRequest = z.infer<typeof AdvanceRolloutRequestSchema>;

export const EndRolloutRequestSchema = z.object({
  reason: z.string().trim().min(1).max(500).optional(),
});
export type EndRolloutRequest = z.infer<typeof EndRolloutRequestSchema>;

export const ChannelDistributionSchema = z.object({
  channelId: z.uuid(),
  /** Highest approved, offerable release; null means "no update" for non-cohort installs. */
  baseline: z.object({ releaseId: z.uuid(), version: z.string() }).nullable(),
  activeRollout: RolloutSchema.nullable(),
});
export type ChannelDistribution = z.infer<typeof ChannelDistributionSchema>;

export const InstallationSchema = z.object({
  id: z.uuid(),
  channelId: z.uuid(),
  platform: PlatformSchema,
  arch: ArchSchema,
  packageType: PackageTypeSchema,
  currentVersion: z.string(),
  sdkVersion: z.string().nullable(),
  createdAt: z.iso.datetime(),
  lastSeenAt: z.iso.datetime(),
});
export type Installation = z.infer<typeof InstallationSchema>;

export const AssignInstallationChannelRequestSchema = z.object({
  channelId: z.uuid(),
});
export type AssignInstallationChannelRequest = z.infer<
  typeof AssignInstallationChannelRequestSchema
>;
