import type { MigrationInterface, QueryRunner } from 'typeorm';

const STATES = `'update.download.started', 'update.download.completed', 'update.verification.failed', 'update.install.started', 'update.install.succeeded', 'update.install.failed'`;

/**
 * M5: update-attempt telemetry (ADR 0006).
 *
 * - `update_attempt_reports` is the append-only raw record. The unique key
 *   (installation, attempt, state) makes retries idempotent.
 * - `update_attempts` is the per-attempt projection: one row per attempt with
 *   its furthest state and at most one terminal outcome, so final outcomes
 *   are counted exactly once.
 * - Both carry application and organization ids for tenant-scoped queries and
 *   are removed with their installation.
 * - `applications.update_reporting_enabled` is the per-application control.
 */
export class CreateUpdateTelemetry1797638400000 implements MigrationInterface {
  name = 'CreateUpdateTelemetry1797638400000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "applications" ADD COLUMN "update_reporting_enabled" boolean NOT NULL DEFAULT true`,
    );

    await queryRunner.query(`
      CREATE TABLE "update_attempt_reports" (
        "id" bigserial NOT NULL,
        "application_id" uuid NOT NULL,
        "organization_id" uuid NOT NULL,
        "installation_id" uuid NOT NULL,
        "attempt_id" uuid NOT NULL,
        "state" character varying(32) NOT NULL,
        "occurred_at" timestamptz NOT NULL,
        "received_at" timestamptz NOT NULL DEFAULT now(),
        "app_version" character varying(128) NOT NULL,
        "sdk_version" character varying(64) NULL,
        "release_id" uuid NULL,
        "rollout_id" uuid NULL,
        "error_code" character varying(64) NULL,
        CONSTRAINT "PK_update_attempt_reports_id" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_update_attempt_reports_dedup" UNIQUE ("installation_id", "attempt_id", "state"),
        CONSTRAINT "CHK_update_attempt_reports_state" CHECK ("state" IN (${STATES})),
        CONSTRAINT "CHK_update_attempt_reports_error_code"
          CHECK ("error_code" IS NULL OR "error_code" ~ '^[a-z0-9_.-]{1,64}$'),
        CONSTRAINT "FK_update_attempt_reports_installation" FOREIGN KEY ("installation_id")
          REFERENCES "installations" ("id") ON DELETE CASCADE,
        CONSTRAINT "FK_update_attempt_reports_application"
          FOREIGN KEY ("application_id", "organization_id")
          REFERENCES "applications" ("id", "organization_id") ON DELETE RESTRICT
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "IDX_update_attempt_reports_received" ON "update_attempt_reports" ("received_at")`,
    );

    await queryRunner.query(`
      CREATE TABLE "update_attempts" (
        "installation_id" uuid NOT NULL,
        "attempt_id" uuid NOT NULL,
        "application_id" uuid NOT NULL,
        "organization_id" uuid NOT NULL,
        "release_id" uuid NULL,
        "rollout_id" uuid NULL,
        "last_state" character varying(32) NOT NULL,
        "outcome" character varying(16) NULL,
        "outcome_at" timestamptz NULL,
        "error_code" character varying(64) NULL,
        "source_version" character varying(128) NOT NULL,
        "first_occurred_at" timestamptz NOT NULL,
        "last_occurred_at" timestamptz NOT NULL,
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_update_attempts" PRIMARY KEY ("installation_id", "attempt_id"),
        CONSTRAINT "CHK_update_attempts_state" CHECK ("last_state" IN (${STATES})),
        CONSTRAINT "CHK_update_attempts_outcome" CHECK (
          ("outcome" IS NULL AND "outcome_at" IS NULL)
          OR ("outcome" IN ('succeeded', 'failed') AND "outcome_at" IS NOT NULL)
        ),
        CONSTRAINT "FK_update_attempts_installation" FOREIGN KEY ("installation_id")
          REFERENCES "installations" ("id") ON DELETE CASCADE,
        CONSTRAINT "FK_update_attempts_application"
          FOREIGN KEY ("application_id", "organization_id")
          REFERENCES "applications" ("id", "organization_id") ON DELETE RESTRICT
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "IDX_update_attempts_app_outcome_at" ON "update_attempts" ("application_id", "outcome_at")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_update_attempts_app_first" ON "update_attempts" ("application_id", "first_occurred_at")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_installations_app_last_seen" ON "installations" ("application_id", "last_seen_at")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "IDX_installations_app_last_seen"`);
    await queryRunner.query(`DROP TABLE "update_attempts"`);
    await queryRunner.query(`DROP TABLE "update_attempt_reports"`);
    await queryRunner.query(`ALTER TABLE "applications" DROP COLUMN "update_reporting_enabled"`);
  }
}
