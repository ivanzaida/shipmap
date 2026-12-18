import { z } from 'zod';

const blankAsUndefined = (value: unknown): unknown => (value === '' ? undefined : value);

export const WorkerEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.url(),
  REDIS_URL: z.url(),
  /** The artifact bucket, as the API sees it; the worker verifies uploads (ADR 0015). */
  S3_ENDPOINT: z.url(),
  S3_REGION: z.string().min(1).default('us-east-1'),
  S3_BUCKET: z.string().min(1),
  S3_ACCESS_KEY_ID: z.string().min(1),
  S3_SECRET_ACCESS_KEY: z.string().min(1),
  S3_FORCE_PATH_STYLE: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),
  /** How often artifacts awaiting verification are picked up. */
  ARTIFACT_VERIFICATION_INTERVAL_SECONDS: z.coerce.number().int().min(1).max(600).default(2),
  /** A claim on an artifact lapses after this long without renewal (renewed every third). */
  ARTIFACT_VERIFICATION_LEASE_SECONDS: z.coerce.number().int().min(15).max(3600).default(120),
  /** Wait before retrying an artifact whose storage I/O failed. */
  ARTIFACT_VERIFICATION_RETRY_SECONDS: z.coerce.number().int().min(1).max(3600).default(30),
  /** Raw update-attempt reports are kept this many days (HANDOVER §11). */
  TELEMETRY_RAW_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(90),
  /** Update-attempt projections are kept this many days after their last report. */
  UPDATE_ATTEMPT_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(365),
  RETENTION_INTERVAL_MINUTES: z.coerce.number().int().min(1).max(1440).default(60),
  /** How often due automatic rollouts are evaluated (HANDOVER §8). */
  SCHEDULER_INTERVAL_SECONDS: z.coerce.number().int().min(5).max(3600).default(60),
  /** How often webhook events are fanned out and due deliveries sent (ADR 0011). */
  WEBHOOK_DELIVERY_INTERVAL_SECONDS: z.coerce.number().int().min(1).max(3600).default(10),
  /** Finished webhook deliveries are kept this many days. */
  WEBHOOK_DELIVERY_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(30),
  /** Deliver to loopback, private or link-local addresses; must match the API setting. */
  WEBHOOK_ALLOW_PRIVATE_TARGETS: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  /** Deliver to plain-http URLs; must match the API setting. */
  WEBHOOK_ALLOW_INSECURE_HTTP: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  /** SMTP server for queued email (ADR 0012); unset means queued email is not sent. */
  SMTP_URL: z.preprocess(
    blankAsUndefined,
    z
      .url()
      .refine((value) => /^smtps?:\/\//.test(value), 'must start with smtp:// or smtps://')
      .optional(),
  ),
  MAIL_FROM: z.preprocess(blankAsUndefined, z.string().min(3).max(320).optional()),
  /** Send over smtp:// without STARTTLS, e.g. to a local Mailpit. Never in production. */
  SMTP_ALLOW_INSECURE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  /** How often due email is sent. */
  EMAIL_DELIVERY_INTERVAL_SECONDS: z.coerce.number().int().min(1).max(3600).default(10),
  /** Sent or failed email metadata is kept this many days. */
  EMAIL_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(30),
  /** Dashboard origin for links in alert emails; alerts need it with SMTP_URL and MAIL_FROM. */
  PUBLIC_URL: z.preprocess(
    blankAsUndefined,
    z
      .url()
      .refine((value) => /^https?:\/\//.test(value), 'must start with http:// or https://')
      .transform((value) => value.replace(/\/+$/, ''))
      .optional(),
  ),
  /** How often outbox events become alert emails and expiry or failure checks run (ADR 0012 §4). */
  ALERTS_INTERVAL_SECONDS: z.coerce.number().int().min(1).max(3600).default(15),
});

/** Alerts are sent only when every email setting is present, like the API's. */
export function alertMail(config: WorkerEnv): { publicUrl: string } | null {
  return config.SMTP_URL && config.MAIL_FROM && config.PUBLIC_URL
    ? { publicUrl: config.PUBLIC_URL }
    : null;
}

export type WorkerEnv = z.infer<typeof WorkerEnvSchema>;

export class EnvironmentValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnvironmentValidationError';
  }
}

export function parseWorkerEnv(source: NodeJS.ProcessEnv = process.env): WorkerEnv {
  const result = WorkerEnvSchema.safeParse(source);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new EnvironmentValidationError(`Invalid worker environment: ${issues}`);
  }
  return result.data;
}
