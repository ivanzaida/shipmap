import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * ADR 0021, amended after review: the highest head sequence accepted for a
 * channel name survives deleting and recreating the channel, so an older
 * genuine head cannot be uploaded again under the same slug. Keyed by
 * application and slug (the names a head signs); goes with the application.
 * An audited reset (owner or admin) sets it back to zero after a jammed
 * sequence and removes the channel's heads.
 */
export class AddChannelHeadSequences1798500000000 implements MigrationInterface {
  name = 'AddChannelHeadSequences1798500000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "channel_head_sequences" (
        "application_id" uuid NOT NULL,
        "channel_slug" character varying(63) NOT NULL,
        "high_water" bigint NOT NULL,
        "updated_at" timestamptz(3) NOT NULL DEFAULT now(),
        CONSTRAINT "PK_channel_head_sequences" PRIMARY KEY ("application_id", "channel_slug"),
        CONSTRAINT "CHK_channel_head_sequences_high_water"
          CHECK ("high_water" BETWEEN 0 AND 9007199254740991),
        CONSTRAINT "FK_channel_head_sequences_application" FOREIGN KEY ("application_id")
          REFERENCES "applications" ("id") ON DELETE CASCADE
      )
    `);
    await queryRunner.query(`
      INSERT INTO "channel_head_sequences" ("application_id", "channel_slug", "high_water")
      SELECT "application_id", "channel_slug", max("sequence")
        FROM "channel_heads"
       GROUP BY "application_id", "channel_slug"
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "channel_head_sequences"`);
  }
}
