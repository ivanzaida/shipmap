import { Column, CreateDateColumn, Entity, Index, PrimaryColumn } from 'typeorm';

/**
 * Durable application events written in the same transaction as the state
 * change that produced them. Job producers and consumers are added with the
 * features that need them; PostgreSQL remains the source of truth.
 */
@Entity({ name: 'outbox' })
@Index('IDX_outbox_processed_at', ['processedAt'])
export class OutboxEntity {
  @PrimaryColumn({ type: 'uuid' })
  id!: string;

  @Column({ name: 'event_type', type: 'varchar', length: 255 })
  eventType!: string;

  @Column({ type: 'jsonb' })
  payload!: Record<string, unknown>;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @Column({ name: 'processed_at', type: 'timestamptz', nullable: true })
  processedAt!: Date | null;

  /** Who caused the event; internal, never part of a webhook payload. */
  @Column({ name: 'actor_type', type: 'varchar', length: 32, nullable: true })
  actorType!: string | null;

  @Column({ name: 'actor_id', type: 'uuid', nullable: true })
  actorId!: string | null;

  /** When email alerts were fanned out from it (ADR 0012 §4). */
  @Column({ name: 'alerts_processed_at', type: 'timestamptz', nullable: true })
  alertsProcessedAt!: Date | null;
}
