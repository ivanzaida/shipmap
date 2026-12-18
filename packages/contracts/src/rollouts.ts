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
 * Changes the plan of a scheduled, running or paused staged rollout
 * (ADR 0020): the stages from the current one on and the health gates
 * (omitted removes them). Once the rollout runs, the current stage's share is
 * fixed and only its duration may change; earlier stages are kept as they
 * were. `expectedPolicyVersion` and `expectedStage` are what the editor
 * loaded; anything else is 409 `rollout_changed`. Ranges and ordering are
 * checked by the domain, which reports a code per field (`stages.1.targetBps`).
 */
export const EditRolloutPolicyRequestSchema = z
  .object({
    stages: z
      .array(
        z
          .object({
            targetBps: z.number().int(),
            minimumDurationSeconds: z.number().int(),
          })
          .strict(),
      )
      .min(1)
      .max(20),
    healthGates: z
      .object({
        windowSeconds: z.number().int(),
        minimumCompletedAttempts: z.number().int(),
        maxFailureRateBps: z.number().int(),
        maxOverduePendingAttempts: z.number().int().optional(),
        onInsufficientData: z.literal('hold'),
        onThresholdExceeded: z.literal('pause'),
      })
      .strict()
      .optional(),
    expectedPolicyVersion: z.number().int().min(1),
    expectedStage: z.number().int().min(0),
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
  /** The enrollment token it registered with, if any (ADR 0016). */
  enrollmentTokenId: z.uuid().nullable(),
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
    'edited',
  ]),
  reason: z.string().nullable(),
  fromStage: z.number().int().nullable(),
  toStage: z.number().int().nullable(),
  fromBps: z.number().int(),
  toBps: z.number().int(),
  /** The policy version the decision was taken under (after the change, for `edited`). */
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
  /** Installations enrolled with this token (ADR 0016). */
  enrollmentTokenId: z.uuid().optional(),
});
export type InstallationQuery = z.infer<typeof InstallationQuerySchema>;
