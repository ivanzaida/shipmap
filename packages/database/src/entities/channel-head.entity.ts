import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn } from 'typeorm';
import { bigintNumber } from './bigint.transformer';
import type { CreatorType } from './release.entity';

/** One envelope signature as submitted with a head (ADR 0021). */
export interface StoredHeadSignature {
  keyId: string;
  signature: string;
}

/**
 * An accepted signed channel head (`shipmap.head.v1`, ADR 0021). The exact
 * bytes are stored and served unchanged; rows are history and never change
 * except the expiry alert stage. The current head is the channel's highest
 * sequence.
 */
@Entity({ name: 'channel_heads' })
export class ChannelHeadEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'organization_id', type: 'uuid' })
  organizationId!: string;

  @Column({ name: 'application_id', type: 'uuid' })
  applicationId!: string;

  @Column({ name: 'channel_id', type: 'uuid' })
  channelId!: string;

  /** The channel slug the signed document names. */
  @Column({ name: 'channel_slug', type: 'varchar', length: 63 })
  channelSlug!: string;

  @Column({ type: 'bigint', transformer: bigintNumber })
  sequence!: number;

  @Column({ type: 'bytea' })
  document!: Buffer;

  @Column({ name: 'document_sha256', type: 'char', length: 64 })
  documentSha256!: string;

  @Column({ type: 'jsonb' })
  signatures!: StoredHeadSignature[];

  @Column({ name: 'release_ids', type: 'uuid', array: true })
  releaseIds!: string[];

  @Column({ name: 'issued_at', type: 'timestamptz' })
  issuedAt!: Date;

  @Column({ name: 'expires_at', type: 'timestamptz' })
  expiresAt!: Date;

  @Column({ name: 'created_by_type', type: 'varchar', length: 16 })
  createdByType!: CreatorType;

  @Column({ name: 'created_by_id', type: 'uuid' })
  createdById!: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz', precision: 3 })
  createdAt!: Date;

  /** 0: no expiry alert yet, 1: the expiring warning, 2: the expired notice. */
  @Column({ name: 'expiry_alert_stage', type: 'smallint', default: 0 })
  expiryAlertStage!: number;
}
