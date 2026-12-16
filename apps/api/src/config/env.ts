import { z } from 'zod';

const booleanString = z
  .enum(['true', 'false'])
  .default('true')
  .transform((value) => value === 'true');

const falseByDefault = z
  .enum(['true', 'false'])
  .default('false')
  .transform((value) => value === 'true');

export const ApiEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.url(),
  REDIS_URL: z.url(),
  S3_ENDPOINT: z.url(),
  S3_REGION: z.string().min(1).default('us-east-1'),
  S3_BUCKET: z.string().min(1),
  S3_ACCESS_KEY_ID: z.string().min(1),
  S3_SECRET_ACCESS_KEY: z.string().min(1),
  S3_FORCE_PATH_STYLE: booleanString,
  /**
   * Endpoint embedded in presigned URLs handed to uploaders and clients, when
   * it differs from the endpoint the API itself uses (e.g. inside Docker).
   */
  S3_PUBLIC_ENDPOINT: z.url().optional(),
  UPLOAD_URL_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
  MAX_ARTIFACT_SIZE_BYTES: z.coerce
    .number()
    .int()
    .min(1)
    .max(Number.MAX_SAFE_INTEGER)
    .default(4 * 1024 * 1024 * 1024),
  DOWNLOAD_URL_TTL_SECONDS: z.coerce.number().int().min(30).max(3600).default(300),
  /** Installation registrations allowed per client IP and application per hour. */
  REGISTRATION_RATE_LIMIT_PER_HOUR: z.coerce.number().int().min(1).max(100000).default(60),
  /** Minimum interval between last-seen writes for one installation. */
  LAST_SEEN_WRITE_INTERVAL_SECONDS: z.coerce.number().int().min(0).max(86400).default(300),
  /** Update-attempt report requests per installation per hour (each up to 50 reports). */
  UPDATE_REPORT_RATE_LIMIT_PER_HOUR: z.coerce.number().int().min(1).max(100000).default(120),
  /**
   * Valid update-attempt reports accepted per application per 24-hour window,
   * across all its installations. Bounds what mass-registered or misbehaving
   * installations can write; clients keep refused reports queued.
   */
  UPDATE_REPORT_QUOTA_PER_APPLICATION_PER_DAY: z.coerce
    .number()
    .int()
    .min(1)
    .max(1_000_000_000)
    .default(500_000),
  /** Allow webhook URLs that point to loopback, private or link-local addresses (ADR 0011). */
  WEBHOOK_ALLOW_PRIVATE_TARGETS: falseByDefault,
  /** Allow plain-http webhook URLs. */
  WEBHOOK_ALLOW_INSECURE_HTTP: falseByDefault,
  CORS_ORIGINS: z
    .string()
    .default('http://localhost:5173')
    .transform((value) =>
      value
        .split(',')
        .map((origin) => origin.trim())
        .filter((origin) => origin.length > 0),
    ),
  JWT_ACCESS_SECRET: z
    .string()
    .min(32, 'must be at least 32 characters')
    .refine((value) => !value.startsWith('replace-with-'), 'must be generated, not a placeholder'),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
  REFRESH_TOKEN_TTL_SECONDS: z.coerce
    .number()
    .int()
    .min(300)
    .max(60 * 60 * 24 * 90)
    .default(60 * 60 * 24 * 14),
  SESSION_MAX_AGE_SECONDS: z.coerce
    .number()
    .int()
    .min(300)
    .max(60 * 60 * 24 * 365)
    .default(60 * 60 * 24 * 30),
  LOGIN_RATE_LIMIT_ATTEMPTS: z.coerce.number().int().min(1).max(1000).default(10),
  LOGIN_RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().min(1).max(86400).default(900),
});

export type ApiEnv = z.infer<typeof ApiEnvSchema>;

export class EnvironmentValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnvironmentValidationError';
  }
}

export function parseApiEnv(source: NodeJS.ProcessEnv = process.env): ApiEnv {
  const result = ApiEnvSchema.safeParse(source);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new EnvironmentValidationError(`Invalid API environment: ${issues}`);
  }
  return result.data;
}
