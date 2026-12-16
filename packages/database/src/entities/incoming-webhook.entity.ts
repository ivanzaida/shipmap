import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

/** Typed incoming events; each type has one fixed action (ADR 0011). */
export type IncomingEventType = 'crash_spike';

export type IncomingWebhookResult =
  'paused' | 'already_paused' | 'no_running_rollout' | 'rejected_signature';

/**
 * A typed incoming event endpoint (ADR 0011): an outside tool reports an event
 * (today only `crash_spike`) and Shipmap pauses one channel's running
 * rollout. Only a hash of the URL token is stored; the optional signing secret
 * is kept to verify signatures.
 */
@Entity({ name: 'incoming_webhooks' })
export class IncomingWebhookEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'organization_id', type: 'uuid' })
  organizationId!: string;

  @Column({ name: 'application_id', type: 'uuid' })
  applicationId!: string;

  @Column({ name: 'channel_id', type: 'uuid' })
  channelId!: string;

  @Column({ type: 'varchar', length: 200 })
  name!: string;

  @Column({ name: 'event_type', type: 'varchar', length: 32 })
  eventType!: IncomingEventType;

  @Column({ name: 'token_hash', type: 'char', length: 64 })
  tokenHash!: string;

  /** Header carrying the hex HMAC-SHA256 of the raw body; set together with the secret. */
  @Column({ name: 'signature_header', type: 'varchar', length: 100, nullable: true })
  signatureHeader!: string | null;

  @Column({ name: 'signing_secret', type: 'varchar', length: 256, nullable: true })
  signingSecret!: string | null;

  @Column({ type: 'boolean', default: true })
  enabled!: boolean;

  @Column({ name: 'created_by_user_id', type: 'uuid' })
  createdByUserId!: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz', precision: 3 })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz', precision: 3 })
  updatedAt!: Date;

  @Column({ name: 'last_called_at', type: 'timestamptz', precision: 3, nullable: true })
  lastCalledAt!: Date | null;

  @Column({ name: 'last_result', type: 'varchar', length: 32, nullable: true })
  lastResult!: IncomingWebhookResult | null;
}
