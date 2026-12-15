import type { MigrationInterface, QueryRunner } from 'typeorm';

const PLATFORMS = `'windows', 'macos', 'linux'`;
const ARCHES = `'x86_64', 'aarch64'`;
const PACKAGE_TYPES = `'msi', 'msix', 'nsis', 'dmg', 'pkg', 'app-tar-gz', 'appimage', 'deb', 'rpm', 'tar-gz', 'zip'`;

/**
 * M2: signing keys, releases, artifacts and channel membership.
 *
 * Invariants enforced here, not only in the API:
 * - a release version is unique per application by SemVer precedence;
 * - release status moves only draft → published → revoked, and a published or
 *   revoked release's signed content can never change;
 * - artifacts can be added, changed or deleted only while their release is a
 *   draft, and a finalized artifact's object key, size and digest never change;
 * - only published releases can be promoted into a channel of the same
 *   application.
 */
export class CreateReleasesAndArtifacts1797465600000 implements MigrationInterface {
  name = 'CreateReleasesAndArtifacts1797465600000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "signing_keys" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "application_id" uuid NOT NULL,
        "key_id" character(32) NOT NULL,
        "name" character varying(200) NOT NULL,
        "public_key" character(43) NOT NULL,
        "status" character varying(16) NOT NULL DEFAULT 'active',
        "created_by_user_id" uuid NOT NULL,
        "created_at" timestamptz(3) NOT NULL DEFAULT now(),
        "revoked_at" timestamptz NULL,
        CONSTRAINT "PK_signing_keys_id" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_signing_keys_application_key_id" UNIQUE ("application_id", "key_id"),
        CONSTRAINT "UQ_signing_keys_id_application" UNIQUE ("id", "application_id"),
        CONSTRAINT "CHK_signing_keys_status" CHECK ("status" IN ('active', 'revoked')),
        CONSTRAINT "CHK_signing_keys_revoked_at"
          CHECK (("status" = 'revoked') = ("revoked_at" IS NOT NULL)),
        CONSTRAINT "FK_signing_keys_application" FOREIGN KEY ("application_id")
          REFERENCES "applications" ("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_signing_keys_created_by" FOREIGN KEY ("created_by_user_id")
          REFERENCES "users" ("id") ON DELETE RESTRICT
      )
    `);

    await queryRunner.query(`
      CREATE TABLE "releases" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "application_id" uuid NOT NULL,
        "version" character varying(128) NOT NULL,
        "version_precedence" character varying(128) NOT NULL,
        "status" character varying(16) NOT NULL DEFAULT 'draft',
        "notes" text NOT NULL DEFAULT '',
        "manifest" bytea NULL,
        "manifest_digest" character(64) NULL,
        "signature" character(86) NULL,
        "signing_key_id" uuid NULL,
        "created_by_type" character varying(16) NOT NULL,
        "created_by_id" uuid NOT NULL,
        "created_at" timestamptz(3) NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        "published_at" timestamptz NULL,
        "revoked_at" timestamptz NULL,
        "revoke_reason" character varying(500) NULL,
        CONSTRAINT "PK_releases_id" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_releases_application_precedence" UNIQUE ("application_id", "version_precedence"),
        CONSTRAINT "UQ_releases_id_application" UNIQUE ("id", "application_id"),
        CONSTRAINT "CHK_releases_status" CHECK ("status" IN ('draft', 'published', 'revoked')),
        CONSTRAINT "CHK_releases_created_by_type" CHECK ("created_by_type" IN ('user', 'api_key')),
        CONSTRAINT "CHK_releases_notes_length" CHECK (char_length("notes") <= 20000),
        CONSTRAINT "CHK_releases_signed_when_published" CHECK (
          "status" = 'draft' OR (
            "manifest" IS NOT NULL AND "manifest_digest" IS NOT NULL
            AND "signature" IS NOT NULL AND "signing_key_id" IS NOT NULL
            AND "published_at" IS NOT NULL
          )
        ),
        CONSTRAINT "CHK_releases_revocation" CHECK (
          ("status" = 'revoked') = ("revoked_at" IS NOT NULL)
          AND ("revoke_reason" IS NULL OR "status" = 'revoked')
        ),
        CONSTRAINT "FK_releases_application" FOREIGN KEY ("application_id")
          REFERENCES "applications" ("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_releases_signing_key" FOREIGN KEY ("signing_key_id", "application_id")
          REFERENCES "signing_keys" ("id", "application_id") ON DELETE RESTRICT
      )
    `);

    await queryRunner.query(`
      CREATE TABLE "artifacts" (
        "id" uuid NOT NULL,
        "release_id" uuid NOT NULL,
        "application_id" uuid NOT NULL,
        "platform" character varying(16) NOT NULL,
        "arch" character varying(16) NOT NULL,
        "package_type" character varying(16) NOT NULL,
        "status" character varying(16) NOT NULL DEFAULT 'pending',
        "declared_size" bigint NOT NULL,
        "declared_sha256" character(64) NOT NULL,
        "staging_key" character varying(512) NOT NULL,
        "object_key" character varying(512) NULL,
        "size_bytes" bigint NULL,
        "sha256" character(64) NULL,
        "failure_reason" character varying(64) NULL,
        "created_at" timestamptz(3) NOT NULL DEFAULT now(),
        "finalized_at" timestamptz NULL,
        CONSTRAINT "PK_artifacts_id" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_artifacts_release_target" UNIQUE ("release_id", "platform", "arch", "package_type"),
        CONSTRAINT "UQ_artifacts_object_key" UNIQUE ("object_key"),
        CONSTRAINT "CHK_artifacts_platform" CHECK ("platform" IN (${PLATFORMS})),
        CONSTRAINT "CHK_artifacts_arch" CHECK ("arch" IN (${ARCHES})),
        CONSTRAINT "CHK_artifacts_package_type" CHECK ("package_type" IN (${PACKAGE_TYPES})),
        CONSTRAINT "CHK_artifacts_status" CHECK ("status" IN ('pending', 'finalized')),
        CONSTRAINT "CHK_artifacts_declared_size" CHECK ("declared_size" > 0),
        CONSTRAINT "CHK_artifacts_finalized" CHECK (
          ("status" = 'finalized') = (
            "object_key" IS NOT NULL AND "size_bytes" IS NOT NULL
            AND "sha256" IS NOT NULL AND "finalized_at" IS NOT NULL
          )
        ),
        CONSTRAINT "FK_artifacts_release" FOREIGN KEY ("release_id", "application_id")
          REFERENCES "releases" ("id", "application_id") ON DELETE RESTRICT
      )
    `);

    await queryRunner.query(`
      CREATE TABLE "channel_releases" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "channel_id" uuid NOT NULL,
        "release_id" uuid NOT NULL,
        "application_id" uuid NOT NULL,
        "promoted_by_type" character varying(16) NOT NULL,
        "promoted_by_id" uuid NOT NULL,
        "promoted_at" timestamptz(3) NOT NULL DEFAULT now(),
        "withdrawn_at" timestamptz NULL,
        CONSTRAINT "PK_channel_releases_id" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_channel_releases_channel_release" UNIQUE ("channel_id", "release_id"),
        CONSTRAINT "CHK_channel_releases_promoted_by_type"
          CHECK ("promoted_by_type" IN ('user', 'api_key')),
        CONSTRAINT "FK_channel_releases_channel" FOREIGN KEY ("channel_id", "application_id")
          REFERENCES "channels" ("id", "application_id") ON DELETE RESTRICT,
        CONSTRAINT "FK_channel_releases_release" FOREIGN KEY ("release_id", "application_id")
          REFERENCES "releases" ("id", "application_id") ON DELETE RESTRICT
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "IDX_channel_releases_release_id" ON "channel_releases" ("release_id")`,
    );

    await queryRunner.query(`
      CREATE FUNCTION shipmap_releases_guard() RETURNS trigger LANGUAGE plpgsql AS $$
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
        END IF;
        RETURN NEW;
      END
      $$
    `);
    await queryRunner.query(`
      CREATE TRIGGER "TRG_releases_guard" BEFORE UPDATE ON "releases"
        FOR EACH ROW EXECUTE FUNCTION shipmap_releases_guard()
    `);
    await queryRunner.query(`
      CREATE FUNCTION shipmap_releases_no_delete() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'releases are never deleted' USING ERRCODE = 'check_violation';
      END
      $$
    `);
    await queryRunner.query(`
      CREATE TRIGGER "TRG_releases_no_delete" BEFORE DELETE ON "releases"
        FOR EACH ROW EXECUTE FUNCTION shipmap_releases_no_delete()
    `);

    await queryRunner.query(`
      CREATE FUNCTION shipmap_artifacts_guard() RETURNS trigger LANGUAGE plpgsql AS $$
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
    await queryRunner.query(`
      CREATE TRIGGER "TRG_artifacts_guard" BEFORE INSERT OR UPDATE OR DELETE ON "artifacts"
        FOR EACH ROW EXECUTE FUNCTION shipmap_artifacts_guard()
    `);

    await queryRunner.query(`
      CREATE FUNCTION shipmap_channel_releases_guard() RETURNS trigger LANGUAGE plpgsql AS $$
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
    await queryRunner.query(`
      CREATE TRIGGER "TRG_channel_releases_guard" BEFORE INSERT OR UPDATE ON "channel_releases"
        FOR EACH ROW EXECUTE FUNCTION shipmap_channel_releases_guard()
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "channel_releases"`);
    await queryRunner.query(`DROP FUNCTION shipmap_channel_releases_guard()`);
    await queryRunner.query(`DROP TABLE "artifacts"`);
    await queryRunner.query(`DROP FUNCTION shipmap_artifacts_guard()`);
    await queryRunner.query(`DROP TABLE "releases"`);
    await queryRunner.query(`DROP FUNCTION shipmap_releases_no_delete()`);
    await queryRunner.query(`DROP FUNCTION shipmap_releases_guard()`);
    await queryRunner.query(`DROP TABLE "signing_keys"`);
  }
}
