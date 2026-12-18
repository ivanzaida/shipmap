import { Column, Entity, PrimaryGeneratedColumn } from 'typeorm';

export type RolloutDecisionKind =
  | 'started'
  | 'stage_advanced'
  | 'completed'
  | 'held'
  | 'paused'
  | 'resumed'
  | 'manual_advance'
  | 'cancelled'
  | 'revoked'
  | 'policy_edited';

/** Append-only history of rollout decisions, by the scheduler or a person. */
@Entity({ name: 'rollout_decisions' })
export class RolloutDecisionEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'rollout_id', type: 'uuid' })
  rolloutId!: string;

  @Column({ name: 'application_id', type: 'uuid' })
  applicationId!: string;

  @Column({ name: 'decided_at', type: 'timestamptz', precision: 3 })
  decidedAt!: Date;

  @Column({ name: 'actor_type', type: 'varchar', length: 16 })
  actorType!: 'scheduler' | 'user' | 'api_key' | 'incoming_webhook';

  @Column({ name: 'actor_id', type: 'uuid', nullable: true })
  actorId!: string | null;

  @Column({ type: 'varchar', length: 32 })
  decision!: RolloutDecisionKind;

  @Column({ type: 'varchar', length: 500, nullable: true })
  reason!: string | null;

  @Column({ name: 'from_stage', type: 'integer', nullable: true })
  fromStage!: number | null;

  @Column({ name: 'to_stage', type: 'integer', nullable: true })
  toStage!: number | null;

  @Column({ name: 'from_bps', type: 'integer' })
  fromBps!: number;

  @Column({ name: 'to_bps', type: 'integer' })
  toBps!: number;

  @Column({ name: 'policy_version', type: 'integer' })
  policyVersion!: number;

  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" })
  details!: Record<string, unknown>;
}
