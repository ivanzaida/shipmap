import type { MigrationInterface, QueryRunner } from 'typeorm';

const ALERTS = [
  'rollout.paused',
  'rollout.completed',
  'rollout.stopped',
  'rollout.started',
  'release.revoked',
  'release.published',
  'api_key.expiring',
  'webhook.failing',
];
const KINDS_BEFORE = ['invitation', 'added_to_organization', 'password_reset', 'password_changed'];
const KINDS_AFTER = [...KINDS_BEFORE, 'alert', 'test'];
const list = (values: string[]) => values.map((value) => `'${value}'`).join(', ');

/**
 * ADR 0012 §4: email alerts.
 *
 * - `notification_preferences` holds a member's explicit choices per
 *   application and alert; a missing row means the role default. Rows go
 *   with the membership and with the application.
 * - `outbox` records who caused an event (kept out of webhook payloads) and
 *   whether alerts were fanned out from it. Events from before this
 *   migration are marked done so nobody gets alerts about the past.
 * - `api_keys` remembers which expiry alert was sent; `webhook_endpoints`
 *   when the last failing alert went out.
 */
export class AddAlerts1797984000000 implements MigrationInterface {
  name = 'AddAlerts1797984000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "notification_preferences" (
        "user_id" uuid NOT NULL,
        "organization_id" uuid NOT NULL,
        "application_id" uuid NOT NULL,
        "alert" character varying(32) NOT NULL,
        "enabled" boolean NOT NULL,
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_notification_preferences" PRIMARY KEY ("user_id", "application_id", "alert"),
        CONSTRAINT "FK_notification_preferences_membership" FOREIGN KEY ("organization_id", "user_id")
          REFERENCES "memberships" ("organization_id", "user_id") ON DELETE CASCADE,
        CONSTRAINT "FK_notification_preferences_application" FOREIGN KEY ("application_id", "organization_id")
          REFERENCES "applications" ("id", "organization_id") ON DELETE CASCADE,
        CONSTRAINT "CHK_notification_preferences_alert" CHECK ("alert" IN (${list(ALERTS)}))
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "IDX_notification_preferences_application" ON "notification_preferences" ("application_id", "alert")`,
    );
    await queryRunner.query(`
      ALTER TABLE "outbox"
        ADD COLUMN "actor_type" character varying(32) NULL,
        ADD COLUMN "actor_id" uuid NULL,
        ADD COLUMN "alerts_processed_at" timestamptz NULL
    `);
    await queryRunner.query(`UPDATE "outbox" SET "alerts_processed_at" = now()`);
    await queryRunner.query(
      `CREATE INDEX "IDX_outbox_alerts_pending" ON "outbox" ("created_at") WHERE "alerts_processed_at" IS NULL`,
    );
    await queryRunner.query(`
      ALTER TABLE "api_keys"
        ADD COLUMN "expiry_alert_stage" smallint NOT NULL DEFAULT 0,
        ADD CONSTRAINT "CHK_api_keys_expiry_alert_stage" CHECK ("expiry_alert_stage" BETWEEN 0 AND 2)
    `);
    await queryRunner.query(`
      ALTER TABLE "webhook_endpoints" ADD COLUMN "failure_alerted_at" timestamptz NULL
    `);
    await queryRunner.query(`
      ALTER TABLE "email_messages"
        DROP CONSTRAINT "CHK_email_messages_kind",
        ADD CONSTRAINT "CHK_email_messages_kind" CHECK ("kind" IN (${list(KINDS_AFTER)}))
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DELETE FROM "email_messages" WHERE "kind" IN ('alert', 'test')`);
    await queryRunner.query(`
      ALTER TABLE "email_messages"
        DROP CONSTRAINT "CHK_email_messages_kind",
        ADD CONSTRAINT "CHK_email_messages_kind" CHECK ("kind" IN (${list(KINDS_BEFORE)}))
    `);
    await queryRunner.query(`ALTER TABLE "webhook_endpoints" DROP COLUMN "failure_alerted_at"`);
    await queryRunner.query(`
      ALTER TABLE "api_keys"
        DROP CONSTRAINT "CHK_api_keys_expiry_alert_stage",
        DROP COLUMN "expiry_alert_stage"
    `);
    await queryRunner.query(`DROP INDEX "IDX_outbox_alerts_pending"`);
    await queryRunner.query(`
      ALTER TABLE "outbox"
        DROP COLUMN "alerts_processed_at",
        DROP COLUMN "actor_id",
        DROP COLUMN "actor_type"
    `);
    await queryRunner.query(`DROP TABLE "notification_preferences"`);
  }
}
