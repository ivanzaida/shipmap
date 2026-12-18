import type { MigrationInterface, QueryRunner } from 'typeorm';

/** The artifact guard both earlier migrations wanted, before the delete exception. */
const GUARD = (purgeException: string, verificationRules: string) => `
  CREATE OR REPLACE FUNCTION shipmap_artifacts_guard() RETURNS trigger LANGUAGE plpgsql AS $$
  DECLARE
    release_status text;
    target_release uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.release_id ELSE NEW.release_id END;
  BEGIN${purgeException}
    SELECT status INTO release_status FROM releases WHERE id = target_release FOR SHARE;
    IF release_status IS DISTINCT FROM 'draft' THEN
      RAISE EXCEPTION 'artifacts of non-draft release % are immutable', target_release
        USING ERRCODE = 'check_violation';
    END IF;${verificationRules ? INSERT_RULE : ''}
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
      END IF;${verificationRules}
    END IF;
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END
  $$
`;

const PURGE_EXCEPTION = `
    IF TG_OP = 'DELETE'
       AND current_setting('shipmap.purge_application', true) = OLD.application_id::text THEN
      RETURN OLD;
    END IF;`;

const INSERT_RULE = `
    IF TG_OP = 'INSERT' AND NEW.status <> 'pending' THEN
      RAISE EXCEPTION 'artifacts start pending' USING ERRCODE = 'check_violation';
    END IF;`;

const VERIFICATION_RULES = `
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
      END IF;`;

/**
 * AddArtifactVerification (ADR 0015) and AllowDeletingTenants (ADR 0019) were
 * written in parallel and each replaced `shipmap_artifacts_guard` whole; the
 * later one dropped the verification rules. This restores the function with
 * both: artifacts start pending and finalize only out of `verifying` with
 * their declared size and digest, and they can be deleted only by the
 * application purge.
 */
export class ReconcileArtifactsGuard1798100000000 implements MigrationInterface {
  name = 'ReconcileArtifactsGuard1798100000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(GUARD(PURGE_EXCEPTION, VERIFICATION_RULES));
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // The function exactly as AllowDeletingTenants left it.
    await queryRunner.query(GUARD(PURGE_EXCEPTION, ''));
  }
}
