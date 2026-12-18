import { Column, Entity, PrimaryColumn } from 'typeorm';

/**
 * The server's own record that it offered a release to an installation
 * (ADR 0016): one row per pair, not one per check.
 */
@Entity({ name: 'update_offers' })
export class UpdateOfferEntity {
  @PrimaryColumn({ name: 'installation_id', type: 'uuid' })
  installationId!: string;

  @PrimaryColumn({ name: 'release_id', type: 'uuid' })
  releaseId!: string;

  @Column({ name: 'application_id', type: 'uuid' })
  applicationId!: string;

  @Column({ name: 'organization_id', type: 'uuid' })
  organizationId!: string;

  /** The rollout of the first offer that came from one. */
  @Column({ name: 'rollout_id', type: 'uuid', nullable: true })
  rolloutId!: string | null;

  @Column({ name: 'first_offered_at', type: 'timestamptz' })
  firstOfferedAt!: Date;

  @Column({ name: 'last_offered_at', type: 'timestamptz' })
  lastOfferedAt!: Date;
}
