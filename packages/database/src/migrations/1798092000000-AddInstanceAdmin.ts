import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * ADR 0018: instance administrators and disabled accounts.
 *
 * - `users.is_instance_admin` marks an instance administrator, independent of
 *   organization roles. Only an account that is not pending can hold it.
 * - `users.disabled_at` records when an account was disabled; it is set
 *   exactly while the status is `disabled`. A disabled account holds no
 *   activation or password-reset token.
 * - A deferred constraint trigger refuses any change that leaves no active
 *   instance administrator once there was one, so the invariant holds even
 *   for writes that bypass the API.
 * - `auth_sessions.user_agent` keeps the User-Agent sent at sign-in (at most
 *   512 characters) so a user can tell their sessions apart. No IP address
 *   is stored.
 */
export class AddInstanceAdmin1798092000000 implements MigrationInterface {
  name = 'AddInstanceAdmin1798092000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "users"
        ADD COLUMN "is_instance_admin" boolean NOT NULL DEFAULT false,
        ADD COLUMN "disabled_at" timestamptz NULL
    `);
    // No code path disabled accounts before; keep any hand-made rows valid.
    await queryRunner.query(`
      UPDATE "users"
         SET "disabled_at" = "updated_at",
             "activation_token_hash" = NULL, "activation_expires_at" = NULL,
             "password_reset_token_hash" = NULL, "password_reset_expires_at" = NULL
       WHERE "status" = 'disabled'
    `);
    await queryRunner.query(`
      ALTER TABLE "users"
        ADD CONSTRAINT "CHK_users_disabled_at"
          CHECK (("status" = 'disabled') = ("disabled_at" IS NOT NULL)),
        ADD CONSTRAINT "CHK_users_disabled_no_tokens" CHECK (
          "status" <> 'disabled'
          OR ("activation_token_hash" IS NULL AND "password_reset_token_hash" IS NULL)
        ),
        ADD CONSTRAINT "CHK_users_instance_admin_not_pending"
          CHECK (NOT "is_instance_admin" OR "status" <> 'pending')
    `);
    await queryRunner.query(
      `CREATE INDEX "IDX_users_instance_admin" ON "users" ("id") WHERE "is_instance_admin"`,
    );
    await queryRunner.query(
      `ALTER TABLE "auth_sessions" ADD COLUMN "user_agent" character varying(512) NULL`,
    );
    await queryRunner.query(`
      CREATE FUNCTION "shipmap_keep_instance_admin"() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM "users" WHERE "is_instance_admin" AND "status" = 'active'
        ) THEN
          RAISE EXCEPTION 'at least one active instance administrator must remain'
            USING ERRCODE = 'check_violation', CONSTRAINT = 'CHK_users_last_instance_admin';
        END IF;
        RETURN NULL;
      END
      $$
    `);
    await queryRunner.query(`
      CREATE CONSTRAINT TRIGGER "TRG_users_keep_instance_admin"
        AFTER UPDATE OR DELETE ON "users"
        DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW
        WHEN (OLD."is_instance_admin" AND OLD."status" = 'active')
        EXECUTE FUNCTION "shipmap_keep_instance_admin"()
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TRIGGER "TRG_users_keep_instance_admin" ON "users"`);
    await queryRunner.query(`DROP FUNCTION "shipmap_keep_instance_admin"()`);
    await queryRunner.query(`ALTER TABLE "auth_sessions" DROP COLUMN "user_agent"`);
    await queryRunner.query(`DROP INDEX "IDX_users_instance_admin"`);
    await queryRunner.query(`
      ALTER TABLE "users"
        DROP CONSTRAINT "CHK_users_instance_admin_not_pending",
        DROP CONSTRAINT "CHK_users_disabled_no_tokens",
        DROP CONSTRAINT "CHK_users_disabled_at",
        DROP COLUMN "disabled_at",
        DROP COLUMN "is_instance_admin"
    `);
  }
}
