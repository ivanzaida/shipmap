import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

@Entity({ name: 'applications' })
export class ApplicationEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'organization_id', type: 'uuid' })
  organizationId!: string;

  @Column({ type: 'varchar', length: 63 })
  slug!: string;

  @Column({ type: 'varchar', length: 200 })
  name!: string;

  @Column({ name: 'registration_enabled', type: 'boolean', default: true })
  registrationEnabled!: boolean;

  /** Per-application control for update-attempt reporting (ADR 0006). */
  @Column({ name: 'update_reporting_enabled', type: 'boolean', default: true })
  updateReportingEnabled!: boolean;

  @Column({ name: 'default_channel_id', type: 'uuid', nullable: true })
  defaultChannelId!: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz', precision: 3 })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
