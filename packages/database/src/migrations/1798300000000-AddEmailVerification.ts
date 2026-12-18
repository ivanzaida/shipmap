import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * ADR 0022: an account joins another organization only with a proven mailbox.
 *
 * - `email_verified_at`: when control of the address was shown (an emailed
 *   token used, the bootstrap owner, or an instance administrator).
 * - `activation_token_disclosed`: the live activation token was shown to the
 *   person who added the member, so using it proves nothing.
 * - `password_reset_via_email`: the live reset token was emailed (as opposed
 *   to issued by an administrator), so completing it proves the mailbox.
 *
 * Existing active and disabled accounts count as proven; existing pending
 * accounts as disclosed, because their tokens were returned to whoever added
 * them.
 */
export class AddEmailVerification1798300000000 implements MigrationInterface {
  name = 'AddEmailVerification1798300000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "users"
        ADD COLUMN "email_verified_at" timestamptz NULL,
        ADD COLUMN "activation_token_disclosed" boolean NOT NULL DEFAULT false,
        ADD COLUMN "password_reset_via_email" boolean NOT NULL DEFAULT false
    `);
    await queryRunner.query(
      `UPDATE "users" SET "email_verified_at" = "created_at" WHERE "status" <> 'pending'`,
    );
    await queryRunner.query(
      `UPDATE "users" SET "activation_token_disclosed" = true WHERE "status" = 'pending'`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "users"
        DROP COLUMN "password_reset_via_email",
        DROP COLUMN "activation_token_disclosed",
        DROP COLUMN "email_verified_at"
    `);
  }
}
