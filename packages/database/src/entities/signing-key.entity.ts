import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn } from 'typeorm';

export type SigningKeyStatus = 'active' | 'revoked';
/** `release` keys sign manifests, `freshness` keys sign channel heads (ADR 0021). */
export type SigningKeyPurpose = 'release' | 'freshness';

/** Publisher-owned Ed25519 public key (ADR 0004/0009). No private keys exist here. */
@Entity({ name: 'signing_keys' })
export class SigningKeyEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'application_id', type: 'uuid' })
  applicationId!: string;

  @Column({ name: 'key_id', type: 'char', length: 32 })
  keyId!: string;

  @Column({ type: 'varchar', length: 200 })
  name!: string;

  /** Raw 32-byte key, base64url without padding. */
  @Column({ name: 'public_key', type: 'char', length: 43 })
  publicKey!: string;

  @Column({ type: 'varchar', length: 16 })
  status!: SigningKeyStatus;

  /** Fixed at registration; a key never changes purpose. */
  @Column({ type: 'varchar', length: 16, default: 'release' })
  purpose!: SigningKeyPurpose;

  @Column({ name: 'created_by_user_id', type: 'uuid' })
  createdByUserId!: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz', precision: 3 })
  createdAt!: Date;

  @Column({ name: 'revoked_at', type: 'timestamptz', nullable: true })
  revokedAt!: Date | null;
}
