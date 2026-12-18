import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

export type UserStatus = 'pending' | 'active' | 'disabled';

@Entity({ name: 'users' })
export class UserEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'email_normalized', type: 'varchar', length: 254 })
  emailNormalized!: string;

  @Column({ name: 'display_name', type: 'varchar', length: 200 })
  displayName!: string;

  @Column({ name: 'password_hash', type: 'text', nullable: true })
  passwordHash!: string | null;

  @Column({ type: 'varchar', length: 16 })
  status!: UserStatus;

  @Column({ name: 'activation_token_hash', type: 'char', length: 64, nullable: true })
  activationTokenHash!: string | null;

  @Column({ name: 'activation_expires_at', type: 'timestamptz', nullable: true })
  activationExpiresAt!: Date | null;

  @Column({ name: 'password_reset_token_hash', type: 'char', length: 64, nullable: true })
  passwordResetTokenHash!: string | null;

  @Column({ name: 'password_reset_expires_at', type: 'timestamptz', nullable: true })
  passwordResetExpiresAt!: Date | null;

  /** Instance administrator (ADR 0018), independent of organization roles. */
  @Column({ name: 'is_instance_admin', type: 'boolean', default: false })
  isInstanceAdmin!: boolean;

  /** When control of the address was shown (ADR 0022); null while unproven. */
  @Column({ name: 'email_verified_at', type: 'timestamptz', nullable: true })
  emailVerifiedAt!: Date | null;

  /** The live activation token was shown to whoever added the member (ADR 0022). */
  @Column({ name: 'activation_token_disclosed', type: 'boolean', default: false })
  activationTokenDisclosed!: boolean;

  /** The live password-reset token was emailed, not issued by an administrator. */
  @Column({ name: 'password_reset_via_email', type: 'boolean', default: false })
  passwordResetViaEmail!: boolean;

  /** Set exactly while the status is `disabled`. */
  @Column({ name: 'disabled_at', type: 'timestamptz', nullable: true })
  disabledAt!: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz', precision: 3 })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
