import type { MigrationInterface, QueryRunner } from 'typeorm';

const STATUSES_BEFORE = ['pending', 'finalized'];
const STATUSES_AFTER = ['pending', 'verifying', 'finalized', 'rejected'];
const list = (values: string[]) => values.map((value) => `'${value}'`).join(', ');

/** The artifact guard as created by CreateReleasesAndArtifacts, for `down`. */
const ARTIFACTS_GUARD_BEFORE = `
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
`;

/**
 * Adds the rule that an artifact becomes finalized only out of `verifying`
 * and only with the declared size and digest it was verified against, and
 * that new rows start `pending`.
 */
const ARTIFACTS_GUARD_AFTER = `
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
    IF TG_OP = 'INSERT' AND NEW.status <> 'pending' THEN
      RAISE EXCEPTION 'artifacts start pending' USING ERRCODE = 'check_violation';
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
      IF NEW.status = 'finalized' AND OLD.status <> 'finalized' AND (
           OLD.status <> 'verifying'
        OR NEW.size_bytes IS DISTINCT FROM OLD.declared_size
        OR NEW.sha256 IS DISTINCT FROM OLD.declared_sha256
        OR NEW.declared_size <> OLD.declared_size
        OR NEW.declared_sha256 <> OLD.declared_sha256) THEN
        RAISE EXCEPTION 'artifact % can be finalized only by verifying its declared size and digest', OLD.id
          USING ERRCODE = 'check_violation';
      END IF;
      IF OLD.status = 'verifying' AND NEW.status = 'verifying' AND (
           NEW.declared_size <> OLD.declared_size
        OR NEW.declared_sha256 <> OLD.declared_sha256) THEN
        RAISE EXCEPTION 'artifact % cannot be re-declared while it is verified', OLD.id
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END
  $$
`;

/** The release guard as created by CreateReleasesAndArtifacts, for `down`. */
const RELEASES_GUARD_BODY = (publishCheck: string) => `
  CREATE OR REPLACE FUNCTION shipmap_releases_guard() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF NEW.id <> OLD.id OR NEW.application_id <> OLD.application_id
       OR NEW.version <> OLD.version OR NEW.version_precedence <> OLD.version_precedence
       OR NEW.created_by_type <> OLD.created_by_type OR NEW.created_by_id <> OLD.created_by_id THEN
      RAISE EXCEPTION 'release identity is immutable' USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.status = NEW.status THEN
      IF OLD.status <> 'draft' AND (
           NEW.notes IS DISTINCT FROM OLD.notes
        OR NEW.manifest IS DISTINCT FROM OLD.manifest
        OR NEW.manifest_digest IS DISTINCT FROM OLD.manifest_digest
        OR NEW.signature IS DISTINCT FROM OLD.signature
        OR NEW.signing_key_id IS DISTINCT FROM OLD.signing_key_id
        OR NEW.published_at IS DISTINCT FROM OLD.published_at
        OR NEW.revoked_at IS DISTINCT FROM OLD.revoked_at
        OR NEW.revoke_reason IS DISTINCT FROM OLD.revoke_reason) THEN
        RAISE EXCEPTION 'published release % is immutable', OLD.id USING ERRCODE = 'check_violation';
      END IF;
    ELSIF NOT ((OLD.status = 'draft' AND NEW.status = 'published')
            OR (OLD.status = 'published' AND NEW.status = 'revoked')) THEN
      RAISE EXCEPTION 'invalid release transition % -> %', OLD.status, NEW.status
        USING ERRCODE = 'check_violation';
    ELSIF OLD.status = 'published' AND (
           NEW.notes IS DISTINCT FROM OLD.notes
        OR NEW.manifest IS DISTINCT FROM OLD.manifest
        OR NEW.manifest_digest IS DISTINCT FROM OLD.manifest_digest
        OR NEW.signature IS DISTINCT FROM OLD.signature
        OR NEW.signing_key_id IS DISTINCT FROM OLD.signing_key_id
        OR NEW.published_at IS DISTINCT FROM OLD.published_at) THEN
      RAISE EXCEPTION 'revocation cannot change signed content' USING ERRCODE = 'check_violation';
    END IF;${publishCheck}
    RETURN NEW;
  END
  $$
`;

const PUBLISH_CHECK = `
    IF OLD.status = 'draft' AND NEW.status = 'published' AND EXISTS (
         SELECT 1 FROM artifacts WHERE release_id = NEW.id AND status <> 'finalized') THEN
      RAISE EXCEPTION 'release % has artifacts that are not finalized', NEW.id
        USING ERRCODE = 'check_violation';
    END IF;`;

/**
 * ADR 0015: artifacts are verified by the worker.
 *
 * - `status` gains `verifying` (finalize was requested; the worker copies and
 *   hashes the upload) and `rejected` (the measured copy did not match the
 *   declaration; `failure_reason` says why).
 * - `verification_requested_at` is set exactly while an artifact is
 *   verifying. A worker claims one by writing a fresh `verification_token`
 *   and `verification_lease_until` (both or neither, only while verifying)
 *   and commits its result only while its token is still the row's.
 * - An artifact is finalized only out of `verifying` with exactly its
 *   declared size and digest, and a release can be published only when all
 *   its artifacts are finalized; both are enforced by the existing guards.
 * - Pending drafts that recorded a failed finalization become `rejected`.
 */
export class AddArtifactVerification1798003500000 implements MigrationInterface {
  name = 'AddArtifactVerification1798003500000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "artifacts"
        DROP CONSTRAINT "CHK_artifacts_status",
        ADD COLUMN "verification_requested_at" timestamptz NULL,
        ADD COLUMN "verification_token" uuid NULL,
        ADD COLUMN "verification_lease_until" timestamptz NULL,
        ADD CONSTRAINT "CHK_artifacts_status" CHECK ("status" IN (${list(STATUSES_AFTER)})),
        ADD CONSTRAINT "CHK_artifacts_verifying" CHECK (
          ("status" = 'verifying') = ("verification_requested_at" IS NOT NULL)
        ),
        ADD CONSTRAINT "CHK_artifacts_verification_claim" CHECK (
          ("verification_token" IS NULL) = ("verification_lease_until" IS NULL)
          AND ("verification_token" IS NULL OR "status" = 'verifying')
        ),
        ADD CONSTRAINT "CHK_artifacts_rejected" CHECK (
          "status" <> 'rejected' OR "failure_reason" IS NOT NULL
        )
    `);
    await queryRunner.query(`
      CREATE INDEX "IDX_artifacts_verifying" ON "artifacts" ("verification_requested_at")
        WHERE "status" = 'verifying'
    `);
    await queryRunner.query(ARTIFACTS_GUARD_AFTER);
    await queryRunner.query(RELEASES_GUARD_BODY(PUBLISH_CHECK));
    await queryRunner.query(`
      UPDATE "artifacts" SET "status" = 'rejected'
       WHERE "status" = 'pending' AND "failure_reason" IS NOT NULL
         AND "release_id" IN (SELECT "id" FROM "releases" WHERE "status" = 'draft')
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      UPDATE "artifacts" SET "status" = 'pending', "verification_requested_at" = NULL,
             "verification_token" = NULL, "verification_lease_until" = NULL
       WHERE "status" IN ('verifying', 'rejected')
    `);
    await queryRunner.query(RELEASES_GUARD_BODY(''));
    await queryRunner.query(ARTIFACTS_GUARD_BEFORE);
    await queryRunner.query(`DROP INDEX "IDX_artifacts_verifying"`);
    await queryRunner.query(`
      ALTER TABLE "artifacts"
        DROP CONSTRAINT "CHK_artifacts_rejected",
        DROP CONSTRAINT "CHK_artifacts_verification_claim",
        DROP CONSTRAINT "CHK_artifacts_verifying",
        DROP CONSTRAINT "CHK_artifacts_status",
        DROP COLUMN "verification_lease_until",
        DROP COLUMN "verification_token",
        DROP COLUMN "verification_requested_at",
        ADD CONSTRAINT "CHK_artifacts_status" CHECK ("status" IN (${list(STATUSES_BEFORE)}))
    `);
  }
}
