import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import type { CreatorType } from './release.entity';

export type RolloutStatusValue =
  'scheduled' | 'running' | 'paused' | 'completed' | 'cancelled' | 'revoked';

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

  /**
   * Automatic rollout policy (HANDOVER §8); null for manual rollouts. Only its
   * future can be edited, bumping `policyVersion` (ADR 0020).
   */
  @Column({ type: 'jsonb', nullable: true })
  policy!: unknown;

  @Column({ name: 'policy_version', type: 'integer', default: 1 })
  policyVersion!: number;

  @Column({ name: 'current_stage', type: 'integer', nullable: true })
  currentStage!: number | null;

  /** Start of the current stage's dwell (reset on resume). */
  @Column({ name: 'stage_entered_at', type: 'timestamptz', nullable: true })
  stageEnteredAt!: Date | null;

  @Column({ name: 'next_evaluation_at', type: 'timestamptz', nullable: true })
  nextEvaluationAt!: Date | null;

  @Column({ name: 'starts_at', type: 'timestamptz', nullable: true })
  startsAt!: Date | null;

  @Column({ name: 'last_decision', type: 'varchar', length: 32, nullable: true })
  lastDecision!: string | null;

  @Column({ name: 'last_decision_at', type: 'timestamptz', nullable: true })
  lastDecisionAt!: Date | null;
}
