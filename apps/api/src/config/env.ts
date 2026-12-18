import { isIP } from 'node:net';
import { z } from 'zod';

const booleanString = z
  .enum(['true', 'false'])
  .default('true')
  .transform((value) => value === 'true');

const falseByDefault = z
  .enum(['true', 'false'])
  .default('false')
  .transform((value) => value === 'true');

/** An unset or empty variable is absent; `SMTP_URL=` in a .env turns email off. */
const blankAsUndefined = (value: unknown): unknown => (value === '' ? undefined : value);

const PROXY_NAMES = ['loopback', 'linklocal', 'uniquelocal'];

/** An address or CIDR range such as `10.0.0.0/8` or `fd00::/8`. */
function isAddressOrRange(value: string): boolean {
  const [address = '', prefix, extra] = value.split('/');
  const family = isIP(address);
  if (family === 0 || extra !== undefined) return false;
  if (prefix === undefined) return true;
  const bits = Number(prefix);
  return /^\d{1,3}$/.test(prefix) && bits <= (family === 4 ? 32 : 128);
}

/**
 * Which proxies may set `X-Forwarded-For` (Express `trust proxy`): `false`
 * (default, the socket address is the client), a hop count, or a comma list of
 * proxy addresses, CIDR ranges and `loopback` / `linklocal` / `uniquelocal`.
 * `true` is refused: it would let any client choose its own address and so
 * escape every per-IP limit.
 */
export const TrustProxySchema = z.preprocess(
  (value) => (value === undefined || value === '' ? 'false' : value),
  z
    .string()
    .trim()
    .transform((value, context): false | number | string[] => {
      if (value === 'false') return false;
      if (/^\d+$/.test(value)) {
        const hops = Number(value);
        if (hops >= 1 && hops <= 10) return hops;
        context.addIssue({ code: 'custom', message: 'a hop count must be 1 to 10' });
        return z.NEVER;
      }
      const entries = value
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry !== '');
      const bad = entries.filter(
        (entry) => !PROXY_NAMES.includes(entry) && !isAddressOrRange(entry),
      );
      if (entries.length === 0 || bad.length > 0 || value === 'true') {
        context.addIssue({
          code: 'custom',
          message:
            'use false, a hop count, or proxy addresses, CIDR ranges, loopback, linklocal or uniquelocal (true is not allowed)',
        });
        return z.NEVER;
      }
      return entries;
    }),
);
export type TrustProxy = z.infer<typeof TrustProxySchema>;

/** `smtp://` (STARTTLS) or `smtps://` (implicit TLS), with optional credentials. */
export const SmtpUrlSchema = z.preprocess(
  blankAsUndefined,
  z
    .url()
    .refine((value) => /^smtps?:\/\//.test(value), 'must start with smtp:// or smtps://')
    .optional(),
);

export const MailFromSchema = z.preprocess(blankAsUndefined, z.string().min(3).max(320).optional());

/** The dashboard origin that email links point to, without a trailing slash. */
const PublicUrlSchema = z.preprocess(
  blankAsUndefined,
  z
    .url()
    .refine((value) => /^https?:\/\//.test(value), 'must be an http(s) URL')
    .transform((value) => value.replace(/\/+$/, ''))
    .optional(),
);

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
  /**
   * Successful installation registrations per application per 24-hour window
   * (ADR 0016). Bounds how fast one application's installations can grow;
   * refused clients back off and retry.
   */
  REGISTRATION_QUOTA_PER_APPLICATION_PER_DAY: z.coerce
    .number()
    .int()
    .min(1)
    .max(100_000_000)
    .default(50_000),
  /** Minimum interval between last-seen writes for one installation (also throttles offer records). */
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
  /** Proxies whose X-Forwarded-For is believed for per-IP limits; see TrustProxySchema. */
  TRUST_PROXY: TrustProxySchema,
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
  /**
   * Invitation and "added to an organization" emails one organization may
   * queue per hour (ADR 0012); each address also gets at most a few per hour.
   */
  INVITATION_EMAIL_RATE_LIMIT_PER_HOUR: z.coerce.number().int().min(1).max(100000).default(50),
  /** Test deliveries (`ping`) per webhook per hour. */
  WEBHOOK_PING_RATE_LIMIT_PER_HOUR: z.coerce.number().int().min(1).max(10000).default(20),
  /**
   * Email (ADR 0012) is on only when SMTP_URL, MAIL_FROM and PUBLIC_URL are all
   * set. The API only queues messages; the worker sends them.
   */
  SMTP_URL: SmtpUrlSchema,
  MAIL_FROM: MailFromSchema,
  PUBLIC_URL: PublicUrlSchema,
});

export type ApiEnv = z.infer<typeof ApiEnvSchema>;

export class EnvironmentValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnvironmentValidationError';
  }
}

/** Whether this server sends email (ADR 0012). */
export function emailEnabled(
  config: Pick<ApiEnv, 'SMTP_URL' | 'MAIL_FROM' | 'PUBLIC_URL'>,
): boolean {
  return Boolean(config.SMTP_URL && config.MAIL_FROM && config.PUBLIC_URL);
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
