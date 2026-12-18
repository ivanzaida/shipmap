import { Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

/** Singleton row (id = 1) that permanently disables the bootstrap path. */
@Entity({ name: 'system_bootstrap' })
export class SystemBootstrapEntity {
  @PrimaryColumn({ type: 'smallint' })
  id!: number;

  @Column({ name: 'user_id', type: 'uuid' })
  userId!: string;

  /** Null once the bootstrap organization has been deleted (ADR 0019). */
  @Column({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId!: string | null;

  @CreateDateColumn({ name: 'completed_at', type: 'timestamptz' })
  completedAt!: Date;
}
