import { z } from 'zod';

/** Built-in update lifecycle states only (ADR 0006). */
export const UpdateAttemptStateSchema = z.enum([
  'update.download.started',
  'update.download.completed',
  'update.verification.failed',
  'update.install.started',
  'update.install.succeeded',
  'update.install.failed',
]);

export const ErrorCodeSchema = z
  .string()
  .regex(/^[a-z0-9_.-]{1,64}$/, 'must be 1-64 lowercase letters, digits, "_", "." or "-"');

/** One report. `strict()` rejects any property not defined here. */
export const UpdateAttemptReportSchema = z
  .object({
    attemptId: z.uuid(),
    state: UpdateAttemptStateSchema,
    occurredAt: z.iso.datetime(),
    appVersion: z.string().min(1).max(128),
    releaseId: z.uuid().optional(),
    rolloutId: z.uuid().optional(),
    errorCode: ErrorCodeSchema.optional(),
  })
  .strict();
export type UpdateAttemptReport = z.infer<typeof UpdateAttemptReportSchema>;

export const MAX_REPORTS_PER_BATCH = 50;

export const ReportUpdateAttemptsRequestSchema = z
  .object({
    sdkVersion: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[\x20-\x7e]+$/)
      .optional(),
    reports: z.array(UpdateAttemptReportSchema).min(1).max(MAX_REPORTS_PER_BATCH),
  })
  .strict();
export type ReportUpdateAttemptsRequest = z.infer<typeof ReportUpdateAttemptsRequestSchema>;

export const ReportUpdateAttemptsResponseSchema = z.object({
  /** New reports stored. */
  accepted: z.number().int(),
  /** Reports already stored earlier (idempotent retries). */
  duplicates: z.number().int(),
  rejected: z.array(
    z.object({
      index: z.number().int(),
      code: z.enum(['too_old', 'unknown_release', 'unknown_rollout']),
    }),
  ),
  /** The application turned update reporting off; nothing was stored. */
  reportingDisabled: z.boolean(),
});
export type ReportUpdateAttemptsResponse = z.infer<typeof ReportUpdateAttemptsResponseSchema>;

// Metrics ----------------------------------------------------------------------

export const MetricsWindowQuerySchema = z.object({
  windowDays: z.coerce.number().int().min(1).max(90).default(7),
});

export const UpdateMetricsQuerySchema = MetricsWindowQuerySchema.extend({
  releaseId: z.uuid().optional(),
  rolloutId: z.uuid().optional(),
});

const WindowSchema = z.object({
  from: z.iso.datetime(),
  to: z.iso.datetime(),
  days: z.number().int(),
});

export const MetricsOverviewSchema = z.object({
  applicationId: z.uuid(),
  generatedAt: z.iso.datetime(),
  window: WindowSchema,
  /** Denominator for every share below: installations seen in the window. */
  activeInstallations: z.number().int(),
  registeredInstallations: z.number().int(),
  versions: z.array(
    z.object({ version: z.string(), installations: z.number().int(), shareBps: z.number().int() }),
  ),
  platforms: z.array(
    z.object({ platform: z.string(), arch: z.string(), installations: z.number().int() }),
  ),
  channels: z.array(
    z.object({ channelId: z.uuid(), slug: z.string(), installations: z.number().int() }),
  ),
});
export type MetricsOverview = z.infer<typeof MetricsOverviewSchema>;

export const UpdateMetricsSchema = z.object({
  applicationId: z.uuid(),
  generatedAt: z.iso.datetime(),
  window: WindowSchema,
  filter: z.object({ releaseId: z.uuid().nullable(), rolloutId: z.uuid().nullable() }),
  /** Denominator for the rates: distinct attempts that reached a terminal outcome in the window. */
  terminalAttempts: z.number().int(),
  succeeded: z.number().int(),
  failed: z.number().int(),
  successRateBps: z.number().int().nullable(),
  failureRateBps: z.number().int().nullable(),
  /** Attempts that started in the window without a terminal outcome yet. */
  pendingAttempts: z.number().int(),
  /** Pending attempts with no report for more than 24 hours. */
  overduePendingAttempts: z.number().int(),
  byRelease: z.array(
    z.object({
      releaseId: z.uuid(),
      version: z.string(),
      succeeded: z.number().int(),
      failed: z.number().int(),
      pending: z.number().int(),
    }),
  ),
  topErrors: z.array(z.object({ errorCode: z.string(), attempts: z.number().int() })),
});
export type UpdateMetrics = z.infer<typeof UpdateMetricsSchema>;

/**
 * Offer → install funnel (ADR 0016). Counts distinct installations: those the
 * server offered a release during the window, and how many of exactly those
 * started an attempt for it, installed it, or only failed. Each stage is a
 * subset of the one before, so every rate is against `offered`.
 */
export const UpdateFunnelSchema = z.object({
  applicationId: z.uuid(),
  generatedAt: z.iso.datetime(),
  window: WindowSchema,
  filter: z.object({ releaseId: z.uuid().nullable(), rolloutId: z.uuid().nullable() }),
  offered: z.number().int(),
  started: z.number().int(),
  succeeded: z.number().int(),
  /** Started and failed without any successful attempt for the release. */
  failed: z.number().int(),
  startRateBps: z.number().int().nullable(),
  installRateBps: z.number().int().nullable(),
  byRelease: z.array(
    z.object({
      releaseId: z.uuid(),
      version: z.string(),
      offered: z.number().int(),
      started: z.number().int(),
      succeeded: z.number().int(),
      failed: z.number().int(),
    }),
  ),
});
export type UpdateFunnel = z.infer<typeof UpdateFunnelSchema>;
