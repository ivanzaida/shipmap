import { Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

/**
 * A registered desktop installation. Its credential (`smi_…`) is stored only
 * as a SHA-256 hash and is not a human identity or a trusted-device proof.
 */
@Entity({ name: 'installations' })
export class InstallationEntity {
  @PrimaryColumn({ type: 'uuid' })
  id!: string;

  @Column({ name: 'application_id', type: 'uuid' })
  applicationId!: string;

  @Column({ name: 'organization_id', type: 'uuid' })
  organizationId!: string;

  @Column({ name: 'channel_id', type: 'uuid' })
  channelId!: string;

  @Column({ name: 'credential_hash', type: 'char', length: 64 })
  credentialHash!: string;

  @Column({ type: 'varchar', length: 16 })
  platform!: string;

  @Column({ type: 'varchar', length: 16 })
  arch!: string;

  @Column({ name: 'package_type', type: 'varchar', length: 16 })
  packageType!: string;

  @Column({ name: 'current_version', type: 'varchar', length: 128 })
  currentVersion!: string;

  @Column({ name: 'sdk_version', type: 'varchar', length: 64, nullable: true })
  sdkVersion!: string | null;

  /** The enrollment token it registered with (ADR 0016), if any. */
  @Column({ name: 'enrollment_token_id', type: 'uuid', nullable: true })
  enrollmentTokenId!: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz', precision: 3 })
  createdAt!: Date;

  @Column({ name: 'last_seen_at', type: 'timestamptz' })
  lastSeenAt!: Date;
}
