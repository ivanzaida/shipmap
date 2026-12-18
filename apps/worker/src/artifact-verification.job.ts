import {
  Inject,
  Injectable,
  Logger,
  type BeforeApplicationShutdown,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import {
  verifyDueArtifacts,
  type ArtifactObjectStore,
  type VerificationRun,
} from '@shipmap/database';
import type { DataSource } from 'typeorm';
import type { WorkerEnv } from './config/env';
import { errorLabel } from './error-label';
import { JobSchedule } from './job-schedule';
import { ARTIFACT_OBJECTS, DATA_SOURCE, WORKER_CONFIG } from './providers';

/** Artifacts verified per run before the next tick picks up the rest. */
const RUN_LIMIT = 20;

/**
 * Verifies artifacts whose finalize was requested (ADR 0015) every
 * ARTIFACT_VERIFICATION_INTERVAL_SECONDS. PostgreSQL holds all state: a claim
 * is a token with a renewed lease, so a restarted or crashed worker's
 * artifacts are picked up again once the lease lapses, and concurrent workers
 * never commit the same artifact twice. Runs within one worker never overlap.
 */
@Injectable()
export class ArtifactVerificationJob implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(ArtifactVerificationJob.name);
  private readonly schedule = new JobSchedule();
  private running = false;

  constructor(
    @Inject(DATA_SOURCE) private readonly dataSource: DataSource,
    @Inject(WORKER_CONFIG) private readonly config: WorkerEnv,
    @Inject(ARTIFACT_OBJECTS) private readonly objects: ArtifactObjectStore,
  ) {}

  onApplicationBootstrap(): void {
    void this.runOnce();
    this.schedule.every(this.config.ARTIFACT_VERIFICATION_INTERVAL_SECONDS * 1000, () =>
      this.runOnce(),
    );
  }

  /**
   * Stops the timer and waits for a run in flight, before connections close.
   * A run killed by the supervisor instead is safe: its claim lapses with the lease.
   */
  beforeApplicationShutdown(): Promise<void> {
    return this.schedule.stop();
  }

  /** Returns null when a previous run is still in progress, the run failed or the job stopped. */
  runOnce(): Promise<VerificationRun | null> {
    return this.schedule.run(() => this.verifyOnce());
  }

  private async verifyOnce(): Promise<VerificationRun | null> {
    if (this.running) {
      return null;
    }
    this.running = true;
    try {
      const run = await verifyDueArtifacts(this.dataSource, this.objects, {
        leaseSeconds: this.config.ARTIFACT_VERIFICATION_LEASE_SECONDS,
        retrySeconds: this.config.ARTIFACT_VERIFICATION_RETRY_SECONDS,
        limit: RUN_LIMIT,
        onError: (artifactId, error) =>
          this.logger.warn(`Artifact ${artifactId} verification step failed: ${errorLabel(error)}`),
      });
      if (run.finalized + run.rejected + run.lost + run.retrying > 0) {
        this.logger.log(
          `Artifacts finalized=${run.finalized} rejected=${run.rejected} lost=${run.lost} retrying=${run.retrying}`,
        );
      }
      return run;
    } catch (error) {
      this.logger.error(`Artifact verification failed: ${errorLabel(error)}`);
      return null;
    } finally {
      this.running = false;
    }
  }
}
