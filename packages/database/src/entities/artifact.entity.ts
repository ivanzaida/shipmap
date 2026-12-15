import { Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';
import { bigintNumber } from './bigint.transformer';

export type ArtifactStatus = 'pending' | 'finalized';

/**
 * A platform artifact handed over by an external build pipeline (ADR 0007).
 * Pending artifacts live under `staging_key`; finalized ones are immutable
 * objects at `object_key` whose size and SHA-256 the server computed itself.
 */
@Entity({ name: 'artifacts' })
export class ArtifactEntity {
  @PrimaryColumn({ type: 'uuid' })
  id!: string;

  @Column({ name: 'release_id', type: 'uuid' })
  releaseId!: string;

  @Column({ name: 'application_id', type: 'uuid' })
  applicationId!: string;

  @Column({ type: 'varchar', length: 16 })
  platform!: string;

  @Column({ type: 'varchar', length: 16 })
  arch!: string;

  @Column({ name: 'package_type', type: 'varchar', length: 16 })
  packageType!: string;

  @Column({ type: 'varchar', length: 16 })
  status!: ArtifactStatus;

  @Column({ name: 'declared_size', type: 'bigint', transformer: bigintNumber })
  declaredSize!: number;

  @Column({ name: 'declared_sha256', type: 'char', length: 64 })
  declaredSha256!: string;

  @Column({ name: 'staging_key', type: 'varchar', length: 512 })
  stagingKey!: string;

  @Column({ name: 'object_key', type: 'varchar', length: 512, nullable: true })
  objectKey!: string | null;

  @Column({ name: 'size_bytes', type: 'bigint', nullable: true, transformer: bigintNumber })
  sizeBytes!: number | null;

  @Column({ type: 'char', length: 64, nullable: true })
  sha256!: string | null;

  @Column({ name: 'failure_reason', type: 'varchar', length: 64, nullable: true })
  failureReason!: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz', precision: 3 })
  createdAt!: Date;

  @Column({ name: 'finalized_at', type: 'timestamptz', nullable: true })
  finalizedAt!: Date | null;
}
