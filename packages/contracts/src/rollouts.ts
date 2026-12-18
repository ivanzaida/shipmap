import { z } from 'zod';
import { PageQuerySchema } from './pagination';
import { ArchSchema, PackageTypeSchema, PlatformSchema } from './releases';

export const BpsSchema = z.number().int().min(0).max(10000);
export const RolloutStatusSchema = z.enum([
  'scheduled',
  'running',
  'paused',
  'completed',
  'cancelled',
  'revoked',
]);

/** Automatic rollout policy (HANDOVER §8); validated again by the domain. */
export const RolloutPolicySchema = z
  .object({
    stages: z
      .array(
        z
          .object({
            targetBps: BpsSchema,
            minimumDurationSeconds: z.number().int().min(0),
          })
          .strict(),
      )
      .min(1)
      .max(20),
    healthGates: z
      .object({
        windowSeconds: z.number().int().min(60),
        minimumCompletedAttempts: z.number().int().min(1),
        maxFailureRateBps: BpsSchema,
        maxOverduePendingAttempts: z.number().int().min(0).optional(),
        onInsufficientData: z.literal('hold'),
        onThresholdExceeded: z.literal('pause'),
      })
      .strict()
      .optional(),
  })
  .strict();
export type RolloutPolicyInput = z.infer<typeof RolloutPolicySchema>;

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
  /** Null for manual rollouts. */
  policy: RolloutPolicySchema.nullable(),
  /** Starts at 1; each policy edit adds one (ADR 0020). */
  policyVersion: z.number().int().min(1),
  currentStage: z.number().int().nullable(),
  stageEnteredAt: z.iso.datetime().nullable(),
  nextEvaluationAt: z.iso.datetime().nullable(),
  startsAt: z.iso.datetime().nullable(),
  lastDecision: z.string().nullable(),
  lastDecisionAt: z.iso.datetime().nullable(),
});
export type Rollout = z.infer<typeof RolloutSchema>;

/** Manual rollout at a fixed percentage, or an automatic staged rollout. */
export const StartRolloutRequestSchema = z.union([
  z.object({ releaseId: z.uuid(), percentageBps: BpsSchema }).strict(),
  z
    .object({
      releaseId: z.uuid(),
      policy: RolloutPolicySchema,
      /** Future start; omitted starts now. */
      startsAt: z.iso.datetime().optional(),
    })
    .strict(),
]);
export type StartRolloutRequest = z.infer<typeof StartRolloutRequestSchema>;

export const AdvanceRolloutRequestSchema = z.object({
  percentageBps: BpsSchema,
  /** Required for automatic rollouts: a manual advance bypasses health gates. */
  reason: z.string().trim().min(1).max(500).optional(),
});
export type AdvanceRolloutRequest = z.infer<typeof AdvanceRolloutRequestSchema>;

/**
 * Replaces the remaining policy of a running or paused automatic rollout
 * (ADR 0020). Stages before the current one must stay as they are and the
 * current stage keeps its target; its duration and everything later may
 * change. `expectedPolicyVersion` is the version the editor saw.
 */
export const EditRolloutPolicyRequestSchema = z
  .object({
    policy: RolloutPolicySchema,
    expectedPolicyVersion: z.number().int().min(1),
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .strict();
export type EditRolloutPolicyRequest = z.infer<typeof EditRolloutPolicyRequestSchema>;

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

export const RolloutDecisionSchema = z.object({
  id: z.uuid(),
  rolloutId: z.uuid(),
  decidedAt: z.iso.datetime(),
  actorType: z.enum(['scheduler', 'user', 'api_key', 'incoming_webhook']),
  actorId: z.uuid().nullable(),
  decision: z.enum([
    'started',
    'stage_advanced',
    'completed',
    'held',
    'paused',
    'resumed',
    'manual_advance',
    'cancelled',
    'revoked',
    'policy_edited',
  ]),
  reason: z.string().nullable(),
  fromStage: z.number().int().nullable(),
  toStage: z.number().int().nullable(),
  fromBps: z.number().int(),
  toBps: z.number().int(),
  /** The policy version the decision was taken under (after the change, for an edit). */
  policyVersion: z.number().int().min(1),
  details: z.record(z.string(), z.unknown()),
});
export type RolloutDecision = z.infer<typeof RolloutDecisionSchema>;

/** Installation list filters (all optional, combined with AND). */
export const InstallationQuerySchema = PageQuerySchema.extend({
  platform: PlatformSchema.optional(),
  channelId: z.uuid().optional(),
  version: z.string().min(1).max(128).optional(),
  /** One installation by its ID, e.g. the one the SDK reports on a user's machine. */
  id: z.uuid().optional(),
});
export type InstallationQuery = z.infer<typeof InstallationQuerySchema>;
