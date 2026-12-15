import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import type { CreatorType } from './release.entity';

export type RolloutStatusValue = 'running' | 'paused' | 'completed' | 'cancelled' | 'revoked';

/** Progressive exposure of one release in one channel (HANDOVER §8). */
@Entity({ name: 'rollouts' })
export class RolloutEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'application_id', type: 'uuid' })
  applicationId!: string;

  @Column({ name: 'channel_id', type: 'uuid' })
  channelId!: string;

  @Column({ name: 'release_id', type: 'uuid' })
  releaseId!: string;

  @Column({ name: 'baseline_release_id', type: 'uuid', nullable: true })
  baselineReleaseId!: string | null;

  @Column({ type: 'varchar', length: 16 })
  status!: RolloutStatusValue;

  @Column({ name: 'percentage_bps', type: 'integer' })
  percentageBps!: number;

  /** 16 random bytes, base64url; fixed for the rollout's lifetime. */
  @Column({ name: 'cohort_salt', type: 'char', length: 22 })
  cohortSalt!: string;

  @Column({ name: 'created_by_type', type: 'varchar', length: 16 })
  createdByType!: CreatorType;

  @Column({ name: 'created_by_id', type: 'uuid' })
  createdById!: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz', precision: 3 })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;

  @Column({ name: 'paused_at', type: 'timestamptz', nullable: true })
  pausedAt!: Date | null;

  @Column({ name: 'completed_at', type: 'timestamptz', nullable: true })
  completedAt!: Date | null;

  @Column({ name: 'ended_at', type: 'timestamptz', nullable: true })
  endedAt!: Date | null;

  @Column({ name: 'end_reason', type: 'varchar', length: 500, nullable: true })
  endReason!: string | null;
}
