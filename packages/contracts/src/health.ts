import { z } from 'zod';

export const DependencyStatusSchema = z.enum(['ok', 'error']);
export type DependencyStatus = z.infer<typeof DependencyStatusSchema>;

export const ReadinessChecksSchema = z.object({
  database: DependencyStatusSchema,
  redis: DependencyStatusSchema,
  storage: DependencyStatusSchema,
});
export type ReadinessChecks = z.infer<typeof ReadinessChecksSchema>;

export const LiveHealthSchema = z.object({
  status: z.literal('ok'),
});
export type LiveHealth = z.infer<typeof LiveHealthSchema>;

export const ReadyHealthSchema = z.object({
  status: z.enum(['ok', 'error']),
  checks: ReadinessChecksSchema,
});
export type ReadyHealth = z.infer<typeof ReadyHealthSchema>;
