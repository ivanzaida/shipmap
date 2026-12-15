import { z } from 'zod';

export const WorkerEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.url(),
  REDIS_URL: z.url(),
  /** Raw update-attempt reports are kept this many days (HANDOVER §11). */
  TELEMETRY_RAW_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(90),
  /** Update-attempt projections are kept this many days after their last report. */
  UPDATE_ATTEMPT_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(365),
  RETENTION_INTERVAL_MINUTES: z.coerce.number().int().min(1).max(1440).default(60),
  /** How often due automatic rollouts are evaluated (HANDOVER §8). */
  SCHEDULER_INTERVAL_SECONDS: z.coerce.number().int().min(5).max(3600).default(60),
});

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
