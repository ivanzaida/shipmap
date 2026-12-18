import type { MigrationInterface, QueryRunner } from 'typeorm';

const UUID_PATTERN = `'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'`;

/** The rollout guard from AddAutomaticRollouts, with `policy_change` spliced in. */
function rolloutGuard(policyChange: string): string {
  return `
      CREATE OR REPLACE FUNCTION shipmap_rollouts_guard() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        release_status text;
        stage integer;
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
           OR NEW.created_by_type <> OLD.created_by_type OR NEW.created_by_id <> OLD.created_by_id THEN
          RAISE EXCEPTION 'rollout identity is immutable' USING ERRCODE = 'check_violation';
        END IF;
        ${policyChange}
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
    `;
}

/**
 * ADR 0020: editing a started rollout's policy, and audit entries by application.
 *
 * - The rollout guard now lets the policy of a scheduled, running or paused
 *   automatic rollout change, only as a separate update that bumps
 *   `policy_version` by exactly one and changes nothing else that matters:
 *   status, stage and percentage stay, the stages before the current one stay
 *   identical and, once the rollout has started, the current stage keeps its
 *   target. A version bump without a policy
 *   change, and every other policy change, is refused.
 * - `rollout_decisions` gains the decision `edited`.
 * - `audit_logs` gains `application_id`, backfilled from the entry's resource
 *   (or its recorded application or channel) unless that application still
 *   exists in another organization; entries of deleted applications (ADR
 *   0019) keep their plain id. Plus an index for listing one application's
 *   entries newest first.
 */
export class EditableRolloutPolicyAndAuditApplication1798200000000 implements MigrationInterface {
  name = 'EditableRolloutPolicyAndAuditApplication1798200000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      rolloutGuard(`
        IF NEW.policy IS DISTINCT FROM OLD.policy OR NEW.policy_version <> OLD.policy_version THEN
          IF OLD.policy IS NULL OR NEW.policy IS NULL OR NEW.policy = OLD.policy
             OR OLD.status NOT IN ('scheduled', 'running', 'paused') OR NEW.status <> OLD.status
             OR NEW.policy_version <> OLD.policy_version + 1
             OR NEW.current_stage IS DISTINCT FROM OLD.current_stage
             OR NEW.percentage_bps <> OLD.percentage_bps
             OR NEW.stage_entered_at IS DISTINCT FROM OLD.stage_entered_at
             OR jsonb_typeof(NEW.policy->'stages') IS DISTINCT FROM 'array'
             OR jsonb_array_length(NEW.policy->'stages') <= OLD.current_stage THEN
            RAISE EXCEPTION 'only the future of an active rollout policy can be edited'
              USING ERRCODE = 'check_violation';
          END IF;
          FOR stage IN 0 .. OLD.current_stage - 1 LOOP
            IF (NEW.policy->'stages'->stage) IS DISTINCT FROM (OLD.policy->'stages'->stage) THEN
              RAISE EXCEPTION 'passed rollout stages cannot change' USING ERRCODE = 'check_violation';
            END IF;
          END LOOP;
          IF OLD.status <> 'scheduled' AND (NEW.policy->'stages'->OLD.current_stage->'targetBps')
             IS DISTINCT FROM (OLD.policy->'stages'->OLD.current_stage->'targetBps') THEN
            RAISE EXCEPTION 'the current rollout stage keeps its target' USING ERRCODE = 'check_violation';
          END IF;
        END IF;`),
    );
    await queryRunner.query(
      `ALTER TABLE "rollout_decisions" DROP CONSTRAINT "CHK_rollout_decisions_decision"`,
    );
    await queryRunner.query(`
      ALTER TABLE "rollout_decisions" ADD CONSTRAINT "CHK_rollout_decisions_decision" CHECK ("decision" IN (
        'started', 'stage_advanced', 'completed', 'held', 'paused', 'resumed',
        'manual_advance', 'cancelled', 'revoked', 'edited'
      ))
    `);

    await queryRunner.query(`ALTER TABLE "audit_logs" ADD COLUMN "application_id" uuid NULL`);
    await queryRunner.query(`
      WITH candidates AS (
        SELECT l.id, l.organization_id, COALESCE(
          CASE l.resource_type
            WHEN 'application' THEN l.resource_id
            WHEN 'channel' THEN (SELECT x.application_id FROM channels x WHERE x.id = l.resource_id)
            WHEN 'release' THEN (SELECT x.application_id FROM releases x WHERE x.id = l.resource_id)
            WHEN 'artifact' THEN (SELECT x.application_id FROM artifacts x WHERE x.id = l.resource_id)
            WHEN 'rollout' THEN (SELECT x.application_id FROM rollouts x WHERE x.id = l.resource_id)
            WHEN 'channel_release' THEN
              (SELECT x.application_id FROM channel_releases x WHERE x.id = l.resource_id)
            WHEN 'installation' THEN
              (SELECT x.application_id FROM installations x WHERE x.id = l.resource_id)
            WHEN 'api_key' THEN (SELECT x.application_id FROM api_keys x WHERE x.id = l.resource_id)
            WHEN 'signing_key' THEN
              (SELECT x.application_id FROM signing_keys x WHERE x.id = l.resource_id)
            WHEN 'webhook' THEN
              (SELECT x.application_id FROM webhook_endpoints x WHERE x.id = l.resource_id)
            WHEN 'incoming_webhook' THEN
              (SELECT x.application_id FROM incoming_webhooks x WHERE x.id = l.resource_id)
            WHEN 'enrollment_token' THEN
              (SELECT x.application_id FROM enrollment_tokens x WHERE x.id = l.resource_id)
          END,
          CASE WHEN l.details->>'applicationId' ~ ${UUID_PATTERN}
            THEN (l.details->>'applicationId')::uuid END,
          CASE WHEN l.details->>'channelId' ~ ${UUID_PATTERN}
            THEN (SELECT x.application_id FROM channels x WHERE x.id = (l.details->>'channelId')::uuid) END
        ) AS application_id
        FROM audit_logs l
        WHERE l.organization_id IS NOT NULL
          AND l.resource_type NOT IN ('organization', 'membership')
      )
      UPDATE audit_logs l SET application_id = c.application_id
        FROM candidates c
        LEFT JOIN applications a ON a.id = c.application_id
       WHERE l.id = c.id AND c.application_id IS NOT NULL
         AND (a.id IS NULL OR a.organization_id = c.organization_id)
    `);
    await queryRunner.query(`
      CREATE INDEX "IDX_audit_logs_organization_application_created" ON "audit_logs"
        ("organization_id", "application_id", "created_at" DESC, "id" DESC)
        WHERE "application_id" IS NOT NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "IDX_audit_logs_organization_application_created"`);
    await queryRunner.query(`ALTER TABLE "audit_logs" DROP COLUMN "application_id"`);
    // Edits recorded with the new decision cannot satisfy the old constraint.
    await queryRunner.query(`DELETE FROM "rollout_decisions" WHERE "decision" = 'edited'`);
    await queryRunner.query(
      `ALTER TABLE "rollout_decisions" DROP CONSTRAINT "CHK_rollout_decisions_decision"`,
    );
    await queryRunner.query(`
      ALTER TABLE "rollout_decisions" ADD CONSTRAINT "CHK_rollout_decisions_decision" CHECK ("decision" IN (
        'started', 'stage_advanced', 'completed', 'held', 'paused', 'resumed',
        'manual_advance', 'cancelled', 'revoked'
      ))
    `);
    await queryRunner.query(
      rolloutGuard(`
        IF NEW.policy IS DISTINCT FROM OLD.policy OR NEW.policy_version <> OLD.policy_version THEN
          RAISE EXCEPTION 'rollout identity and policy are immutable' USING ERRCODE = 'check_violation';
        END IF;`),
    );
  }
}
