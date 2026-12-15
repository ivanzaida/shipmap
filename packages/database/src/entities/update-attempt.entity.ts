import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

/** Per-attempt projection of update telemetry; one terminal outcome at most. */
@Entity({ name: 'update_attempts' })
export class UpdateAttemptEntity {
  @PrimaryColumn({ name: 'installation_id', type: 'uuid' })
  installationId!: string;

  @PrimaryColumn({ name: 'attempt_id', type: 'uuid' })
  attemptId!: string;

  @Column({ name: 'application_id', type: 'uuid' })
  applicationId!: string;

  @Column({ name: 'organization_id', type: 'uuid' })
  organizationId!: string;

  @Column({ name: 'release_id', type: 'uuid', nullable: true })
  releaseId!: string | null;

  @Column({ name: 'rollout_id', type: 'uuid', nullable: true })
  rolloutId!: string | null;

  @Column({ name: 'last_state', type: 'varchar', length: 32 })
  lastState!: string;

  @Column({ type: 'varchar', length: 16, nullable: true })
  outcome!: 'succeeded' | 'failed' | null;

  @Column({ name: 'outcome_at', type: 'timestamptz', nullable: true })
  outcomeAt!: Date | null;

  @Column({ name: 'error_code', type: 'varchar', length: 64, nullable: true })
  errorCode!: string | null;

  @Column({ name: 'source_version', type: 'varchar', length: 128 })
  sourceVersion!: string;

  @Column({ name: 'first_occurred_at', type: 'timestamptz' })
  firstOccurredAt!: Date;

  @Column({ name: 'last_occurred_at', type: 'timestamptz' })
  lastOccurredAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
