import type { MigrationInterface, QueryRunner } from 'typeorm';

const PLATFORMS = `'windows', 'macos', 'linux'`;
const ARCHES = `'x86_64', 'aarch64'`;
const PACKAGE_TYPES = `'msi', 'msix', 'nsis', 'dmg', 'pkg', 'app-tar-gz', 'appimage', 'deb', 'rpm', 'tar-gz', 'zip'`;

/**
 * M3: installations, manual rollouts, channel visibility and approved
 * baselines.
 *
 * Invariants enforced here:
 * - at most one running or paused rollout per channel (partial unique index),
 *   which also serializes concurrent rollout starts;
 * - rollouts start only for published releases, never lower their
 *   percentage, follow running ⇄ paused → completed|cancelled|revoked, and
 *   terminal rollouts never change;
 * - withdrawal and baseline approval of a channel release happen at most once
 *   and are never undone.
 */
export class CreateInstallationsAndRollouts1797552000000 implements MigrationInterface {
  name = 'CreateInstallationsAndRollouts1797552000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "channels"
        ADD COLUMN "visibility" character varying(16) NOT NULL DEFAULT 'private',
        ADD CONSTRAINT "CHK_channels_visibility" CHECK ("visibility" IN ('public', 'private'))
    `);
    await queryRunner.query(`
      UPDATE "channels" SET "visibility" = 'public'
       WHERE "id" IN (SELECT "default_channel_id" FROM "applications" WHERE "default_channel_id" IS NOT NULL)
    `);

    await queryRunner.query(
      `ALTER TABLE "channel_releases" ADD COLUMN "approved_at" timestamptz NULL`,
    );
    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION shipmap_channel_releases_guard() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        release_status text;
      BEGIN
        IF TG_OP = 'UPDATE' THEN
          IF NEW.channel_id <> OLD.channel_id OR NEW.release_id <> OLD.release_id
             OR NEW.application_id <> OLD.application_id OR NEW.promoted_at <> OLD.promoted_at
             OR NEW.promoted_by_type <> OLD.promoted_by_type OR NEW.promoted_by_id <> OLD.promoted_by_id THEN
            RAISE EXCEPTION 'channel release identity is immutable' USING ERRCODE = 'check_violation';
          END IF;
          IF OLD.withdrawn_at IS NOT NULL AND NEW.withdrawn_at IS DISTINCT FROM OLD.withdrawn_at THEN
            RAISE EXCEPTION 'withdrawal cannot be undone or changed' USING ERRCODE = 'check_violation';
          END IF;
          IF OLD.approved_at IS NOT NULL AND NEW.approved_at IS DISTINCT FROM OLD.approved_at THEN
            RAISE EXCEPTION 'baseline approval cannot be undone or changed' USING ERRCODE = 'check_violation';
          END IF;
        END IF;
        IF TG_OP = 'INSERT' THEN
          SELECT status INTO release_status FROM releases WHERE id = NEW.release_id FOR SHARE;
          IF release_status IS DISTINCT FROM 'published' THEN
            RAISE EXCEPTION 'only published releases can be promoted' USING ERRCODE = 'check_violation';
          END IF;
        END IF;
        RETURN NEW;
      END
      $$
    `);

    await queryRunner.query(`
      CREATE TABLE "installations" (
        "id" uuid NOT NULL,
        "application_id" uuid NOT NULL,
        "organization_id" uuid NOT NULL,
        "channel_id" uuid NOT NULL,
        "credential_hash" character(64) NOT NULL,
        "platform" character varying(16) NOT NULL,
        "arch" character varying(16) NOT NULL,
        "package_type" character varying(16) NOT NULL,
        "current_version" character varying(128) NOT NULL,
        "sdk_version" character varying(64) NULL,
        "created_at" timestamptz(3) NOT NULL DEFAULT now(),
        "last_seen_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_installations_id" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_installations_credential_hash" UNIQUE ("credential_hash"),
        CONSTRAINT "CHK_installations_platform" CHECK ("platform" IN (${PLATFORMS})),
        CONSTRAINT "CHK_installations_arch" CHECK ("arch" IN (${ARCHES})),
        CONSTRAINT "CHK_installations_package_type" CHECK ("package_type" IN (${PACKAGE_TYPES})),
        CONSTRAINT "FK_installations_application_organization"
          FOREIGN KEY ("application_id", "organization_id")
          REFERENCES "applications" ("id", "organization_id") ON DELETE RESTRICT,
        CONSTRAINT "FK_installations_channel" FOREIGN KEY ("channel_id", "application_id")
          REFERENCES "channels" ("id", "application_id") ON DELETE RESTRICT
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "IDX_installations_application_created" ON "installations" ("application_id", "created_at", "id")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_installations_channel_id" ON "installations" ("channel_id")`,
    );

    await queryRunner.query(`
      CREATE TABLE "rollouts" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "application_id" uuid NOT NULL,
        "channel_id" uuid NOT NULL,
        "release_id" uuid NOT NULL,
        "baseline_release_id" uuid NULL,
        "status" character varying(16) NOT NULL,
        "percentage_bps" integer NOT NULL,
        "cohort_salt" character(22) NOT NULL,
        "created_by_type" character varying(16) NOT NULL,
        "created_by_id" uuid NOT NULL,
        "created_at" timestamptz(3) NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        "paused_at" timestamptz NULL,
        "completed_at" timestamptz NULL,
        "ended_at" timestamptz NULL,
        "end_reason" character varying(500) NULL,
        CONSTRAINT "PK_rollouts_id" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_rollouts_status"
          CHECK ("status" IN ('running', 'paused', 'completed', 'cancelled', 'revoked')),
        CONSTRAINT "CHK_rollouts_percentage" CHECK ("percentage_bps" BETWEEN 0 AND 10000),
        CONSTRAINT "CHK_rollouts_created_by_type" CHECK ("created_by_type" IN ('user', 'api_key')),
        CONSTRAINT "CHK_rollouts_completed" CHECK (
          ("status" = 'completed') = ("completed_at" IS NOT NULL)
          AND ("status" <> 'completed' OR "percentage_bps" = 10000)
        ),
        CONSTRAINT "CHK_rollouts_paused" CHECK (("status" = 'paused') = ("paused_at" IS NOT NULL)),
        CONSTRAINT "CHK_rollouts_ended" CHECK (
          ("status" IN ('cancelled', 'revoked')) = ("ended_at" IS NOT NULL)
        ),
        CONSTRAINT "FK_rollouts_channel" FOREIGN KEY ("channel_id", "application_id")
          REFERENCES "channels" ("id", "application_id") ON DELETE RESTRICT,
        CONSTRAINT "FK_rollouts_release" FOREIGN KEY ("release_id", "application_id")
          REFERENCES "releases" ("id", "application_id") ON DELETE RESTRICT,
        CONSTRAINT "FK_rollouts_baseline_release" FOREIGN KEY ("baseline_release_id", "application_id")
          REFERENCES "releases" ("id", "application_id") ON DELETE RESTRICT
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX "UQ_rollouts_active_channel" ON "rollouts" ("channel_id")
        WHERE "status" IN ('running', 'paused')
    `);
    await queryRunner.query(
      `CREATE INDEX "IDX_rollouts_channel_created" ON "rollouts" ("channel_id", "created_at" DESC, "id" DESC)`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_rollouts_release_id" ON "rollouts" ("release_id")`);

    await queryRunner.query(`
      CREATE FUNCTION shipmap_rollouts_guard() RETURNS trigger LANGUAGE plpgsql AS $$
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
    await queryRunner.query(`
      CREATE TRIGGER "TRG_rollouts_guard" BEFORE INSERT OR UPDATE ON "rollouts"
        FOR EACH ROW EXECUTE FUNCTION shipmap_rollouts_guard()
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "rollouts"`);
    await queryRunner.query(`DROP FUNCTION shipmap_rollouts_guard()`);
    await queryRunner.query(`DROP TABLE "installations"`);
    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION shipmap_channel_releases_guard() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        release_status text;
      BEGIN
        IF TG_OP = 'UPDATE' AND (NEW.channel_id <> OLD.channel_id OR NEW.release_id <> OLD.release_id
            OR NEW.application_id <> OLD.application_id OR NEW.promoted_at <> OLD.promoted_at) THEN
          RAISE EXCEPTION 'channel release identity is immutable' USING ERRCODE = 'check_violation';
        END IF;
        IF TG_OP = 'INSERT' THEN
          SELECT status INTO release_status FROM releases WHERE id = NEW.release_id FOR SHARE;
          IF release_status IS DISTINCT FROM 'published' THEN
            RAISE EXCEPTION 'only published releases can be promoted' USING ERRCODE = 'check_violation';
          END IF;
        END IF;
        RETURN NEW;
      END
      $$
    `);
    await queryRunner.query(`ALTER TABLE "channel_releases" DROP COLUMN "approved_at"`);
    await queryRunner.query(`ALTER TABLE "channels" DROP CONSTRAINT "CHK_channels_visibility"`);
    await queryRunner.query(`ALTER TABLE "channels" DROP COLUMN "visibility"`);
  }
}
