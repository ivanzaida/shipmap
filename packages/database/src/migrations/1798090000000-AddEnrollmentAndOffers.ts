import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * ADR 0016: enrollment tokens and server-recorded offers.
 *
 * - `enrollment_tokens` register new installations straight into one private
 *   channel. Only the secret's SHA-256 is stored; the use count can never pass
 *   the limit.
 * - `installations.enrollment_token_id` remembers which token enrolled an
 *   installation (null when it registered without one or the token is gone).
 * - `update_offers` keeps one row per installation and offered release: the
 *   offer side of the offer → install funnel. Rows go with the installation
 *   or the release.
 */
export class AddEnrollmentAndOffers1798090000000 implements MigrationInterface {
  name = 'AddEnrollmentAndOffers1798090000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "enrollment_tokens" (
        "id" uuid NOT NULL,
        "organization_id" uuid NOT NULL,
        "application_id" uuid NOT NULL,
        "channel_id" uuid NOT NULL,
        "name" character varying(200) NOT NULL,
        "secret_hash" character(64) NOT NULL,
        "expires_at" timestamptz NULL,
        "max_uses" integer NULL,
        "use_count" integer NOT NULL DEFAULT 0,
        "created_by_user_id" uuid NOT NULL,
        "created_at" timestamptz(3) NOT NULL DEFAULT now(),
        "last_used_at" timestamptz NULL,
        "revoked_at" timestamptz NULL,
        CONSTRAINT "PK_enrollment_tokens_id" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_enrollment_tokens_max_uses" CHECK ("max_uses" IS NULL OR "max_uses" > 0),
        CONSTRAINT "CHK_enrollment_tokens_use_count" CHECK (
          "use_count" >= 0 AND ("max_uses" IS NULL OR "use_count" <= "max_uses")
        ),
        CONSTRAINT "FK_enrollment_tokens_application_organization"
          FOREIGN KEY ("application_id", "organization_id")
          REFERENCES "applications" ("id", "organization_id") ON DELETE CASCADE,
        CONSTRAINT "FK_enrollment_tokens_channel" FOREIGN KEY ("channel_id", "application_id")
          REFERENCES "channels" ("id", "application_id") ON DELETE CASCADE,
        CONSTRAINT "FK_enrollment_tokens_created_by" FOREIGN KEY ("created_by_user_id")
          REFERENCES "users" ("id") ON DELETE RESTRICT
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "IDX_enrollment_tokens_application_created" ON "enrollment_tokens" ("application_id", "created_at", "id")`,
    );
    await queryRunner.query(`
      ALTER TABLE "installations"
        ADD COLUMN "enrollment_token_id" uuid NULL,
        ADD CONSTRAINT "FK_installations_enrollment_token" FOREIGN KEY ("enrollment_token_id")
          REFERENCES "enrollment_tokens" ("id") ON DELETE SET NULL
    `);
    await queryRunner.query(
      `CREATE INDEX "IDX_installations_enrollment_token" ON "installations" ("enrollment_token_id") WHERE "enrollment_token_id" IS NOT NULL`,
    );

    await queryRunner.query(`
      CREATE TABLE "update_offers" (
        "installation_id" uuid NOT NULL,
        "release_id" uuid NOT NULL,
        "application_id" uuid NOT NULL,
        "organization_id" uuid NOT NULL,
        "rollout_id" uuid NULL,
        "first_offered_at" timestamptz NOT NULL,
        "last_offered_at" timestamptz NOT NULL,
        CONSTRAINT "PK_update_offers" PRIMARY KEY ("installation_id", "release_id"),
        CONSTRAINT "CHK_update_offers_order" CHECK ("first_offered_at" <= "last_offered_at"),
        CONSTRAINT "FK_update_offers_installation" FOREIGN KEY ("installation_id")
          REFERENCES "installations" ("id") ON DELETE CASCADE,
        CONSTRAINT "FK_update_offers_release" FOREIGN KEY ("release_id", "application_id")
          REFERENCES "releases" ("id", "application_id") ON DELETE CASCADE,
        CONSTRAINT "FK_update_offers_rollout" FOREIGN KEY ("rollout_id")
          REFERENCES "rollouts" ("id") ON DELETE SET NULL,
        CONSTRAINT "FK_update_offers_application"
          FOREIGN KEY ("application_id", "organization_id")
          REFERENCES "applications" ("id", "organization_id") ON DELETE RESTRICT
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "IDX_update_offers_app_last_offered" ON "update_offers" ("application_id", "last_offered_at")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_update_offers_last_offered" ON "update_offers" ("last_offered_at")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "update_offers"`);
    await queryRunner.query(`DROP INDEX "IDX_installations_enrollment_token"`);
    await queryRunner.query(`
      ALTER TABLE "installations"
        DROP CONSTRAINT "FK_installations_enrollment_token",
        DROP COLUMN "enrollment_token_id"
    `);
    await queryRunner.query(`DROP TABLE "enrollment_tokens"`);
  }
}
