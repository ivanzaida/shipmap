import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * ADR 0019: deleting organizations, applications and channels.
 *
 * - Releases stay undeletable and artifacts of non-draft releases immutable,
 *   except inside a transaction that has set the transaction-local
 *   `shipmap.purge_application` to the row's application id. Only the
 *   deletion service sets it, after authorization.
 * - Audit entries outlive their organization: the foreign key from
 *   `audit_logs` is dropped and the organization id stays as a plain value.
 * - The bootstrap record survives the deletion of the bootstrap organization
 *   (its organization becomes null; bootstrap stays disabled).
 */
export class AllowDeletingTenants1798086190000 implements MigrationInterface {
  name = 'AllowDeletingTenants1798086190000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION shipmap_releases_no_delete() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF current_setting('shipmap.purge_application', true) = OLD.application_id::text THEN
          RETURN OLD;
        END IF;
        RAISE EXCEPTION 'releases are never deleted' USING ERRCODE = 'check_violation';
      END
      $$
    `);
    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION shipmap_artifacts_guard() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        release_status text;
        target_release uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.release_id ELSE NEW.release_id END;
      BEGIN
        IF TG_OP = 'DELETE'
           AND current_setting('shipmap.purge_application', true) = OLD.application_id::text THEN
          RETURN OLD;
        END IF;
        SELECT status INTO release_status FROM releases WHERE id = target_release FOR SHARE;
        IF release_status IS DISTINCT FROM 'draft' THEN
          RAISE EXCEPTION 'artifacts of non-draft release % are immutable', target_release
            USING ERRCODE = 'check_violation';
        END IF;
        IF TG_OP = 'UPDATE' THEN
          IF NEW.id <> OLD.id OR NEW.release_id <> OLD.release_id
             OR NEW.application_id <> OLD.application_id THEN
            RAISE EXCEPTION 'artifact identity is immutable' USING ERRCODE = 'check_violation';
          END IF;
          IF OLD.status = 'finalized' AND (
               NEW.status <> OLD.status
            OR NEW.object_key IS DISTINCT FROM OLD.object_key
            OR NEW.size_bytes IS DISTINCT FROM OLD.size_bytes
            OR NEW.sha256 IS DISTINCT FROM OLD.sha256
            OR NEW.platform <> OLD.platform OR NEW.arch <> OLD.arch
            OR NEW.package_type <> OLD.package_type) THEN
            RAISE EXCEPTION 'finalized artifact % is immutable', OLD.id USING ERRCODE = 'check_violation';
          END IF;
        END IF;
        RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
      END
      $$
    `);

    await queryRunner.query(
      `ALTER TABLE "audit_logs" DROP CONSTRAINT "FK_audit_logs_organization"`,
    );

    await queryRunner.query(`
      ALTER TABLE "system_bootstrap"
        DROP CONSTRAINT "FK_system_bootstrap_organization",
        ALTER COLUMN "organization_id" DROP NOT NULL,
        ADD CONSTRAINT "FK_system_bootstrap_organization" FOREIGN KEY ("organization_id")
          REFERENCES "organizations" ("id") ON DELETE SET NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Rows whose organization is gone cannot get their foreign keys back.
    await queryRunner.query(`
      DELETE FROM "audit_logs" a
       WHERE a."organization_id" IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM "organizations" o WHERE o."id" = a."organization_id")
    `);
    await queryRunner.query(`
      ALTER TABLE "audit_logs" ADD CONSTRAINT "FK_audit_logs_organization"
        FOREIGN KEY ("organization_id") REFERENCES "organizations" ("id") ON DELETE RESTRICT
    `);
    await queryRunner.query(`DELETE FROM "system_bootstrap" WHERE "organization_id" IS NULL`);
    await queryRunner.query(`
      ALTER TABLE "system_bootstrap"
        DROP CONSTRAINT "FK_system_bootstrap_organization",
        ALTER COLUMN "organization_id" SET NOT NULL,
        ADD CONSTRAINT "FK_system_bootstrap_organization" FOREIGN KEY ("organization_id")
          REFERENCES "organizations" ("id") ON DELETE RESTRICT
    `);

    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION shipmap_releases_no_delete() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'releases are never deleted' USING ERRCODE = 'check_violation';
      END
      $$
    `);
    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION shipmap_artifacts_guard() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        release_status text;
        target_release uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.release_id ELSE NEW.release_id END;
      BEGIN
        SELECT status INTO release_status FROM releases WHERE id = target_release FOR SHARE;
        IF release_status IS DISTINCT FROM 'draft' THEN
          RAISE EXCEPTION 'artifacts of non-draft release % are immutable', target_release
            USING ERRCODE = 'check_violation';
        END IF;
        IF TG_OP = 'UPDATE' THEN
          IF NEW.id <> OLD.id OR NEW.release_id <> OLD.release_id
             OR NEW.application_id <> OLD.application_id THEN
            RAISE EXCEPTION 'artifact identity is immutable' USING ERRCODE = 'check_violation';
          END IF;
          IF OLD.status = 'finalized' AND (
               NEW.status <> OLD.status
            OR NEW.object_key IS DISTINCT FROM OLD.object_key
            OR NEW.size_bytes IS DISTINCT FROM OLD.size_bytes
            OR NEW.sha256 IS DISTINCT FROM OLD.sha256
            OR NEW.platform <> OLD.platform OR NEW.arch <> OLD.arch
            OR NEW.package_type <> OLD.package_type) THEN
            RAISE EXCEPTION 'finalized artifact % is immutable', OLD.id USING ERRCODE = 'check_violation';
          END IF;
        END IF;
        RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
      END
      $$
    `);
  }
}
