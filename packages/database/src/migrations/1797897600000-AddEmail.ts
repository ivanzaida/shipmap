import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * ADR 0012: email for account flows.
 *
 * - `users` gains a password-reset token: only its SHA-256 hash and expiry
 *   are stored, both set or both unset, like the activation token.
 * - `email_messages` is the mail queue the worker sends from. A pending row
 *   holds the rendered message (which can contain a one-time link); a sent or
 *   failed row must have its subject kept but its bodies erased, which the
 *   database enforces.
 */
export class AddEmail1797897600000 implements MigrationInterface {
  name = 'AddEmail1797897600000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "users"
        ADD COLUMN "password_reset_token_hash" character(64) NULL,
        ADD COLUMN "password_reset_expires_at" timestamptz NULL,
        ADD CONSTRAINT "UQ_users_password_reset_token_hash" UNIQUE ("password_reset_token_hash"),
        ADD CONSTRAINT "CHK_users_password_reset_pair" CHECK (
          ("password_reset_token_hash" IS NULL) = ("password_reset_expires_at" IS NULL)
        )
    `);
    await queryRunner.query(`
      CREATE TABLE "email_messages" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "kind" character varying(32) NOT NULL,
        "user_id" uuid NULL,
        "recipient" character varying(254) NOT NULL,
        "subject" character varying(300) NOT NULL,
        "body_text" text NULL,
        "body_html" text NULL,
        "status" character varying(16) NOT NULL DEFAULT 'pending',
        "attempts" integer NOT NULL DEFAULT 0,
        "next_attempt_at" timestamptz(3) NULL,
        "last_attempt_at" timestamptz(3) NULL,
        "last_error" character varying(200) NULL,
        "sent_at" timestamptz(3) NULL,
        "created_at" timestamptz(3) NOT NULL DEFAULT now(),
        CONSTRAINT "PK_email_messages_id" PRIMARY KEY ("id"),
        CONSTRAINT "FK_email_messages_user" FOREIGN KEY ("user_id")
          REFERENCES "users" ("id") ON DELETE SET NULL,
        CONSTRAINT "CHK_email_messages_kind" CHECK (
          "kind" IN ('invitation', 'added_to_organization', 'password_reset', 'password_changed')
        ),
        CONSTRAINT "CHK_email_messages_status" CHECK ("status" IN ('pending', 'sent', 'failed')),
        CONSTRAINT "CHK_email_messages_attempts" CHECK ("attempts" >= 0),
        CONSTRAINT "CHK_email_messages_pending_due" CHECK (
          ("status" = 'pending') = ("next_attempt_at" IS NOT NULL)
        ),
        CONSTRAINT "CHK_email_messages_body_erased" CHECK (
          CASE WHEN "status" = 'pending'
            THEN "body_text" IS NOT NULL AND "body_html" IS NOT NULL
            ELSE "body_text" IS NULL AND "body_html" IS NULL
          END
        ),
        CONSTRAINT "CHK_email_messages_sent_at" CHECK (("status" = 'sent') = ("sent_at" IS NOT NULL))
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "IDX_email_messages_due" ON "email_messages" ("next_attempt_at") WHERE "status" = 'pending'`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_email_messages_user_created" ON "email_messages" ("user_id", "created_at" DESC)`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "email_messages"`);
    await queryRunner.query(`
      ALTER TABLE "users"
        DROP CONSTRAINT "CHK_users_password_reset_pair",
        DROP CONSTRAINT "UQ_users_password_reset_token_hash",
        DROP COLUMN "password_reset_expires_at",
        DROP COLUMN "password_reset_token_hash"
    `);
  }
}
