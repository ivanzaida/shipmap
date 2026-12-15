import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * M6: automatic rollouts.
 *
 * - Rollouts gain a persisted policy and policy version, the current stage,
 *   when it was entered, when it is next due for evaluation, an optional
 *   scheduled start and the last scheduler decision.
 * - `scheduled` becomes a state that already occupies the channel's single
 *   active-rollout slot.
 * - `rollout_decisions` is the append-only decision history (stage changes,
 *   holds, pauses, manual overrides with reasons).
 * - The rollout guard additionally allows scheduled → running|cancelled|revoked,
 *   keeps the stage index monotonic and the policy immutable.
 */
export class AddAutomaticRollouts1797724800000 implements MigrationInterface {
  name = 'AddAutomaticRollouts1797724800000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "rollouts"
        ADD COLUMN "policy" jsonb NULL,
        ADD COLUMN "policy_version" integer NOT NULL DEFAULT 1,
        ADD COLUMN "current_stage" integer NULL,
        ADD COLUMN "stage_entered_at" timestamptz NULL,
        ADD COLUMN "next_evaluation_at" timestamptz NULL,
        ADD COLUMN "starts_at" timestamptz NULL,
        ADD COLUMN "last_decision" character varying(32) NULL,
        ADD COLUMN "last_decision_at" timestamptz NULL
    `);
    await queryRunner.query(`ALTER TABLE "rollouts" DROP CONSTRAINT "CHK_rollouts_status"`);
    await queryRunner.query(`
      ALTER TABLE "rollouts" ADD CONSTRAINT "CHK_rollouts_status"
        CHECK ("status" IN ('scheduled', 'running', 'paused', 'completed', 'cancelled', 'revoked'))
    `);
    await queryRunner.query(`
      ALTER TABLE "rollouts" ADD CONSTRAINT "CHK_rollouts_policy_stage" CHECK (
        ("policy" IS NULL AND "current_stage" IS NULL)
        OR ("policy" IS NOT NULL AND "current_stage" IS NOT NULL AND "current_stage" >= 0
            AND "stage_entered_at" IS NOT NULL)
      )
    `);
    await queryRunner.query(`
      ALTER TABLE "rollouts" ADD CONSTRAINT "CHK_rollouts_scheduled"
        CHECK ("status" <> 'scheduled' OR ("starts_at" IS NOT NULL AND "policy" IS NOT NULL))
    `);
    await queryRunner.query(`DROP INDEX "UQ_rollouts_active_channel"`);
    await queryRunner.query(`
      CREATE UNIQUE INDEX "UQ_rollouts_active_channel" ON "rollouts" ("channel_id")
        WHERE "status" IN ('scheduled', 'running', 'paused')
    `);
    await queryRunner.query(`
      CREATE INDEX "IDX_rollouts_due" ON "rollouts" ("next_evaluation_at")
        WHERE "status" IN ('scheduled', 'running') AND "policy" IS NOT NULL
    `);

    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION shipmap_rollouts_guard() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        release_status text;
      BEGIN
        IF TG_OP = 'INSERT' THEN
          IF NEW.status NOT IN ('running', 'scheduled') THEN
            RAISE EXCEPTION 'rollouts start running or scheduled' USING ERRCODE = 'check_violation';
          END IF;
          SELECT status INTO release_status FROM releases WHERE id = NEW.release_id FOR SHARE;
          IF release_status IS DISTINCT FROM 'published' THEN
            RAISE EXCEPTION 'rollouts require a published release' USING ERRCODE = 'check_violation';
          END IF;
          RETURN NEW;
        END IF;

        IF NEW.id <> OLD.id OR NEW.application_id <> OLD.application_id OR NEW.channel_id <> OLD.channel_id
           OR NEW.release_id <> OLD.release_id
           OR NEW.baseline_release_id IS DISTINCT FROM OLD.baseline_release_id
           OR NEW.cohort_salt <> OLD.cohort_salt OR NEW.created_at <> OLD.created_at
           OR NEW.created_by_type <> OLD.created_by_type OR NEW.created_by_id <> OLD.created_by_id
           OR NEW.policy IS DISTINCT FROM OLD.policy OR NEW.policy_version <> OLD.policy_version THEN
          RAISE EXCEPTION 'rollout identity and policy are immutable' USING ERRCODE = 'check_violation';
        END IF;
        IF OLD.status IN ('completed', 'cancelled', 'revoked') THEN
          RAISE EXCEPTION 'rollout % is terminal', OLD.id USING ERRCODE = 'check_violation';
        END IF;
        IF NEW.percentage_bps < OLD.percentage_bps THEN
          RAISE EXCEPTION 'rollout percentage cannot decrease' USING ERRCODE = 'check_violation';
        END IF;
        IF NEW.current_stage < OLD.current_stage THEN
          RAISE EXCEPTION 'rollout stage cannot go back' USING ERRCODE = 'check_violation';
        END IF;
        IF NEW.status <> OLD.status AND NOT (
             (OLD.status = 'scheduled' AND NEW.status IN ('running', 'cancelled', 'revoked'))
          OR (OLD.status = 'running' AND NEW.status IN ('paused', 'completed', 'cancelled', 'revoked'))
          OR (OLD.status = 'paused' AND NEW.status IN ('running', 'cancelled', 'revoked'))) THEN
          RAISE EXCEPTION 'invalid rollout transition % -> %', OLD.status, NEW.status
            USING ERRCODE = 'check_violation';
        END IF;
        IF OLD.status = 'paused' AND NEW.status = 'paused' AND NEW.percentage_bps <> OLD.percentage_bps THEN
          RAISE EXCEPTION 'a paused rollout keeps its percentage' USING ERRCODE = 'check_violation';
        END IF;
        RETURN NEW;
      END
      $$
    `);

    await queryRunner.query(`
      CREATE TABLE "rollout_decisions" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "rollout_id" uuid NOT NULL,
        "application_id" uuid NOT NULL,
        "decided_at" timestamptz(3) NOT NULL,
        "actor_type" character varying(16) NOT NULL,
        "actor_id" uuid NULL,
        "decision" character varying(32) NOT NULL,
        "reason" character varying(500) NULL,
        "from_stage" integer NULL,
        "to_stage" integer NULL,
        "from_bps" integer NOT NULL,
        "to_bps" integer NOT NULL,
        "policy_version" integer NOT NULL,
        "details" jsonb NOT NULL DEFAULT '{}'::jsonb,
        CONSTRAINT "PK_rollout_decisions_id" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_rollout_decisions_actor" CHECK ("actor_type" IN ('scheduler', 'user', 'api_key')),
        CONSTRAINT "CHK_rollout_decisions_decision" CHECK ("decision" IN (
          'started', 'stage_advanced', 'completed', 'held', 'paused', 'resumed',
          'manual_advance', 'cancelled', 'revoked'
        )),
        CONSTRAINT "FK_rollout_decisions_rollout" FOREIGN KEY ("rollout_id")
          REFERENCES "rollouts" ("id") ON DELETE RESTRICT
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "IDX_rollout_decisions_rollout" ON "rollout_decisions" ("rollout_id", "decided_at" DESC, "id" DESC)`,
    );

    // Health-gate queries filter telemetry by rollout and time.
    await queryRunner.query(
      `CREATE INDEX "IDX_update_attempts_rollout_outcome_at" ON "update_attempts" ("rollout_id", "outcome_at")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_update_attempt_reports_rollout_received" ON "update_attempt_reports" ("rollout_id", "received_at")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "IDX_update_attempt_reports_rollout_received"`);
    await queryRunner.query(`DROP INDEX "IDX_update_attempts_rollout_outcome_at"`);
    await queryRunner.query(`DROP TABLE "rollout_decisions"`);
    await queryRunner.query(`DROP INDEX "IDX_rollouts_due"`);
    await queryRunner.query(`DROP INDEX "UQ_rollouts_active_channel"`);
    await queryRunner.query(`
      CREATE UNIQUE INDEX "UQ_rollouts_active_channel" ON "rollouts" ("channel_id")
        WHERE "status" IN ('running', 'paused')
    `);
    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION shipmap_rollouts_guard() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        release_status text;
      BEGIN
        IF TG_OP = 'INSERT' THEN
          IF NEW.status <> 'running' THEN
            RAISE EXCEPTION 'rollouts start running' USING ERRCODE = 'check_violation';
          END IF;
          SELECT status INTO release_status FROM releases WHERE id = NEW.release_id FOR SHARE;
          IF release_status IS DISTINCT FROM 'published' THEN
            RAISE EXCEPTION 'rollouts require a published release' USING ERRCODE = 'check_violation';
          END IF;
          RETURN NEW;
        END IF;
        IF NEW.id <> OLD.id OR NEW.application_id <> OLD.application_id OR NEW.channel_id <> OLD.channel_id
           OR NEW.release_id <> OLD.release_id
           OR NEW.baseline_release_id IS DISTINCT FROM OLD.baseline_release_id
           OR NEW.cohort_salt <> OLD.cohort_salt OR NEW.created_at <> OLD.created_at
           OR NEW.created_by_type <> OLD.created_by_type OR NEW.created_by_id <> OLD.created_by_id THEN
          RAISE EXCEPTION 'rollout identity is immutable' USING ERRCODE = 'check_violation';
        END IF;
        IF OLD.status IN ('completed', 'cancelled', 'revoked') THEN
          RAISE EXCEPTION 'rollout % is terminal', OLD.id USING ERRCODE = 'check_violation';
        END IF;
        IF NEW.percentage_bps < OLD.percentage_bps THEN
          RAISE EXCEPTION 'rollout percentage cannot decrease' USING ERRCODE = 'check_violation';
        END IF;
        IF NEW.status <> OLD.status AND NOT (
             (OLD.status = 'running' AND NEW.status IN ('paused', 'completed', 'cancelled', 'revoked'))
          OR (OLD.status = 'paused' AND NEW.status IN ('running', 'cancelled', 'revoked'))) THEN
          RAISE EXCEPTION 'invalid rollout transition % -> %', OLD.status, NEW.status
            USING ERRCODE = 'check_violation';
        END IF;
        IF OLD.status = 'paused' AND NEW.status = 'paused' AND NEW.percentage_bps <> OLD.percentage_bps THEN
          RAISE EXCEPTION 'a paused rollout keeps its percentage' USING ERRCODE = 'check_violation';
        END IF;
        RETURN NEW;
      END
      $$
    `);
    await queryRunner.query(`ALTER TABLE "rollouts" DROP CONSTRAINT "CHK_rollouts_scheduled"`);
    await queryRunner.query(`ALTER TABLE "rollouts" DROP CONSTRAINT "CHK_rollouts_policy_stage"`);
    await queryRunner.query(`ALTER TABLE "rollouts" DROP CONSTRAINT "CHK_rollouts_status"`);
    await queryRunner.query(`
      ALTER TABLE "rollouts" ADD CONSTRAINT "CHK_rollouts_status"
        CHECK ("status" IN ('running', 'paused', 'completed', 'cancelled', 'revoked'))
    `);
    await queryRunner.query(`
      ALTER TABLE "rollouts"
        DROP COLUMN "last_decision_at",
        DROP COLUMN "last_decision",
        DROP COLUMN "starts_at",
        DROP COLUMN "next_evaluation_at",
        DROP COLUMN "stage_entered_at",
        DROP COLUMN "current_stage",
        DROP COLUMN "policy_version",
        DROP COLUMN "policy"
    `);
  }
}
