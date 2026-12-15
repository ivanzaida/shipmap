export const HEALTH_CHECKS = Symbol('HEALTH_CHECKS');

export interface DependencyChecks {
  database: () => Promise<void>;
  redis: () => Promise<void>;
  storage: () => Promise<void>;
}
