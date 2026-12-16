import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * ADR 0011: integration points for external crash-reporting tools.
 *
 * - `webhook_endpoints`: per-application outbound webhook targets.
 * - `webhook_deliveries`: one row per event and endpoint with retry state;
 *   unique per (endpoint, event) so fan-out is idempotent.
 * - `incoming_webhooks`: typed incoming events (`crash_spike`) that an outside
 *   tool sends to a URL; each pauses one channel's running rollout. Only a
 *   hash of the URL token is stored; an optional HMAC signature header is
 *   provider-neutral.
 * - Rollout decisions and audit entries can be made by an incoming webhook.
 * - `outbox` gets an index for the unprocessed queue.
 */
export class AddCrashToolIntegration1797811200000 implements MigrationInterface {
  name = 'AddCrashToolIntegration1797811200000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "webhook_endpoints" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "organization_id" uuid NOT NULL,
        "application_id" uuid NOT NULL,
        "url" character varying(2048) NOT NULL,
        "description" character varying(200) NULL,
        "event_types" text[] NOT NULL,
        "secret" character varying(128) NOT NULL,
        "enabled" boolean NOT NULL DEFAULT true,
        "created_by_user_id" uuid NOT NULL,
        "created_at" timestamptz(3) NOT NULL DEFAULT now(),
        "updated_at" timestamptz(3) NOT NULL DEFAULT now(),
        CONSTRAINT "PK_webhook_endpoints_id" PRIMARY KEY ("id"),
        CONSTRAINT "FK_webhook_endpoints_application" FOREIGN KEY ("application_id", "organization_id")
          REFERENCES "applications" ("id", "organization_id") ON DELETE CASCADE,
        CONSTRAINT "FK_webhook_endpoints_creator" FOREIGN KEY ("created_by_user_id")
          REFERENCES "users" ("id"),
        CONSTRAINT "CHK_webhook_endpoints_event_types" CHECK (
          cardinality("event_types") > 0
          AND "event_types" <@ ARRAY[
            'release.published', 'release.revoked', 'release.withdrawn',
            'rollout.started', 'rollout.scheduled', 'rollout.advanced', 'rollout.paused',
            'rollout.resumed', 'rollout.completed', 'rollout.cancelled', 'rollout.revoked'
          ]::text[]
        ),
        CONSTRAINT "CHK_webhook_endpoints_url" CHECK ("url" ~ '^https?://')
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "IDX_webhook_endpoints_application" ON "webhook_endpoints" ("application_id")`,
    );
    await queryRunner.query(`
      CREATE TABLE "webhook_deliveries" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "endpoint_id" uuid NOT NULL,
        "application_id" uuid NOT NULL,
        "event_id" uuid NOT NULL,
        "event_type" character varying(64) NOT NULL,
        "payload" jsonb NOT NULL,
        "status" character varying(16) NOT NULL,
        "attempts" integer NOT NULL DEFAULT 0,
        "next_attempt_at" timestamptz(3) NULL,
        "last_attempt_at" timestamptz(3) NULL,
        "last_status_code" integer NULL,
        "last_error" character varying(200) NULL,
        "delivered_at" timestamptz(3) NULL,
        "created_at" timestamptz(3) NOT NULL DEFAULT now(),
        CONSTRAINT "PK_webhook_deliveries_id" PRIMARY KEY ("id"),
        CONSTRAINT "FK_webhook_deliveries_endpoint" FOREIGN KEY ("endpoint_id")
          REFERENCES "webhook_endpoints" ("id") ON DELETE CASCADE,
        CONSTRAINT "UQ_webhook_deliveries_endpoint_event" UNIQUE ("endpoint_id", "event_id"),
        CONSTRAINT "CHK_webhook_deliveries_status" CHECK ("status" IN ('pending', 'delivered', 'failed')),
        CONSTRAINT "CHK_webhook_deliveries_attempts" CHECK ("attempts" >= 0),
        CONSTRAINT "CHK_webhook_deliveries_pending_due" CHECK (
          ("status" = 'pending') = ("next_attempt_at" IS NOT NULL)
        )
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "IDX_webhook_deliveries_due" ON "webhook_deliveries" ("next_attempt_at") WHERE "status" = 'pending'`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_webhook_deliveries_endpoint_created" ON "webhook_deliveries" ("endpoint_id", "created_at" DESC)`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_outbox_unprocessed" ON "outbox" ("created_at") WHERE "processed_at" IS NULL`,
    );
    await queryRunner.query(`
      CREATE TABLE "incoming_webhooks" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "organization_id" uuid NOT NULL,
        "application_id" uuid NOT NULL,
        "channel_id" uuid NOT NULL,
        "name" character varying(200) NOT NULL,
        "event_type" character varying(32) NOT NULL,
        "token_hash" character(64) NOT NULL,
        "signature_header" character varying(100) NULL,
        "signing_secret" character varying(256) NULL,
        "enabled" boolean NOT NULL DEFAULT true,
        "created_by_user_id" uuid NOT NULL,
        "created_at" timestamptz(3) NOT NULL DEFAULT now(),
        "updated_at" timestamptz(3) NOT NULL DEFAULT now(),
        "last_called_at" timestamptz(3) NULL,
        "last_result" character varying(32) NULL,
        CONSTRAINT "PK_incoming_webhooks_id" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_incoming_webhooks_token_hash" UNIQUE ("token_hash"),
        CONSTRAINT "FK_incoming_webhooks_application" FOREIGN KEY ("application_id", "organization_id")
          REFERENCES "applications" ("id", "organization_id") ON DELETE CASCADE,
        CONSTRAINT "FK_incoming_webhooks_channel" FOREIGN KEY ("channel_id", "application_id")
          REFERENCES "channels" ("id", "application_id") ON DELETE CASCADE,
        CONSTRAINT "FK_incoming_webhooks_creator" FOREIGN KEY ("created_by_user_id")
          REFERENCES "users" ("id"),
        CONSTRAINT "CHK_incoming_webhooks_event_type" CHECK ("event_type" IN ('crash_spike')),
        CONSTRAINT "CHK_incoming_webhooks_signature" CHECK (
          ("signature_header" IS NULL) = ("signing_secret" IS NULL)
        ),
        CONSTRAINT "CHK_incoming_webhooks_last_result" CHECK (
          "last_result" IS NULL
          OR "last_result" IN ('paused', 'already_paused', 'no_running_rollout', 'rejected_signature')
        )
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "IDX_incoming_webhooks_application" ON "incoming_webhooks" ("application_id")`,
    );
    await queryRunner.query(
      `ALTER TABLE "rollout_decisions" DROP CONSTRAINT "CHK_rollout_decisions_actor"`,
    );
    await queryRunner.query(`
      ALTER TABLE "rollout_decisions" ADD CONSTRAINT "CHK_rollout_decisions_actor"
        CHECK ("actor_type" IN ('scheduler', 'user', 'api_key', 'incoming_webhook'))
    `);
    await queryRunner.query(`ALTER TABLE "audit_logs" DROP CONSTRAINT "CHK_audit_logs_actor_type"`);
    await queryRunner.query(`
      ALTER TABLE "audit_logs" ADD CONSTRAINT "CHK_audit_logs_actor_type"
        CHECK ("actor_type" IN ('user', 'api_key', 'system', 'incoming_webhook'))
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "audit_logs" DROP CONSTRAINT "CHK_audit_logs_actor_type"`);
    await queryRunner.query(`
      ALTER TABLE "audit_logs" ADD CONSTRAINT "CHK_audit_logs_actor_type"
        CHECK ("actor_type" IN ('user', 'api_key', 'system'))
    `);
    await queryRunner.query(
      `ALTER TABLE "rollout_decisions" DROP CONSTRAINT "CHK_rollout_decisions_actor"`,
    );
    await queryRunner.query(`
      ALTER TABLE "rollout_decisions" ADD CONSTRAINT "CHK_rollout_decisions_actor"
        CHECK ("actor_type" IN ('scheduler', 'user', 'api_key'))
    `);
    await queryRunner.query(`DROP TABLE "incoming_webhooks"`);
    await queryRunner.query(`DROP INDEX "IDX_outbox_unprocessed"`);
    await queryRunner.query(`DROP TABLE "webhook_deliveries"`);
    await queryRunner.query(`DROP TABLE "webhook_endpoints"`);
  }
}
