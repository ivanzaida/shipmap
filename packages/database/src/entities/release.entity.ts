import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

export type ReleaseStatusValue = 'draft' | 'published' | 'revoked';
export type CreatorType = 'user' | 'api_key';

@Entity({ name: 'releases' })
export class ReleaseEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'application_id', type: 'uuid' })
  applicationId!: string;

  @Column({ type: 'varchar', length: 128 })
  version!: string;

  @Column({ name: 'version_precedence', type: 'varchar', length: 128 })
  versionPrecedence!: string;

  @Column({ type: 'varchar', length: 16 })
  status!: ReleaseStatusValue;

  @Column({ type: 'text' })
  notes!: string;

  /** Exact signed manifest bytes as submitted by the publisher. */
  @Column({ type: 'bytea', nullable: true })
  manifest!: Buffer | null;

  @Column({ name: 'manifest_digest', type: 'char', length: 64, nullable: true })
  manifestDigest!: string | null;

  @Column({ type: 'char', length: 86, nullable: true })
  signature!: string | null;

  @Column({ name: 'signing_key_id', type: 'uuid', nullable: true })
  signingKeyId!: string | null;

  @Column({ name: 'created_by_type', type: 'varchar', length: 16 })
  createdByType!: CreatorType;

  @Column({ name: 'created_by_id', type: 'uuid' })
  createdById!: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz', precision: 3 })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;

  @Column({ name: 'published_at', type: 'timestamptz', nullable: true })
  publishedAt!: Date | null;

  @Column({ name: 'revoked_at', type: 'timestamptz', nullable: true })
  revokedAt!: Date | null;

  @Column({ name: 'revoke_reason', type: 'varchar', length: 500, nullable: true })
  revokeReason!: string | null;
}
