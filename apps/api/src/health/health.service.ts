import { Inject, Injectable } from '@nestjs/common';
import type { DependencyStatus, LiveHealth, ReadyHealth } from '@shipmap/contracts';
import { HEALTH_CHECKS, type DependencyChecks } from './health.types';

@Injectable()
export class HealthService {
  constructor(@Inject(HEALTH_CHECKS) private readonly checks: DependencyChecks) {}

  live(): LiveHealth {
    return { status: 'ok' };
  }

  async ready(): Promise<ReadyHealth> {
    const [database, redis, storage] = await Promise.all([
      this.runCheck(this.checks.database),
      this.runCheck(this.checks.redis),
      this.runCheck(this.checks.storage),
    ]);
    const status = database === 'ok' && redis === 'ok' && storage === 'ok' ? 'ok' : 'error';

    return { status, checks: { database, redis, storage } };
  }

  private async runCheck(check: () => Promise<void>): Promise<DependencyStatus> {
    try {
      await check();
      return 'ok';
    } catch {
      return 'error';
    }
  }
}
