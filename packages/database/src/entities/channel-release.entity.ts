import { Column, Entity, PrimaryGeneratedColumn } from 'typeorm';
import type { CreatorType } from './release.entity';

/** Membership of a published release in a channel. Promotion never re-uploads. */
@Entity({ name: 'channel_releases' })
export class ChannelReleaseEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'channel_id', type: 'uuid' })
  channelId!: string;

  @Column({ name: 'release_id', type: 'uuid' })
  releaseId!: string;

  @Column({ name: 'application_id', type: 'uuid' })
  applicationId!: string;

  @Column({ name: 'promoted_by_type', type: 'varchar', length: 16 })
  promotedByType!: CreatorType;

  @Column({ name: 'promoted_by_id', type: 'uuid' })
  promotedById!: string;

  @Column({ name: 'promoted_at', type: 'timestamptz', precision: 3, default: () => 'now()' })
  promotedAt!: Date;

  @Column({ name: 'withdrawn_at', type: 'timestamptz', nullable: true })
  withdrawnAt!: Date | null;

  /**
   * Set when a rollout of this release reached 100% in the channel. The
   * channel baseline is the highest approved, offerable release.
   */
  @Column({ name: 'approved_at', type: 'timestamptz', nullable: true })
  approvedAt!: Date | null;
}
