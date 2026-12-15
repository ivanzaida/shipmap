import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * M1: users, sessions, organizations, memberships, applications, channels,
 * CI API keys, audit log and the one-time bootstrap marker.
 *
 * Cross-tenant relationships are enforced with composite foreign keys so that
 * a default channel always belongs to its application and an API key's
 * application always belongs to the key's organization.
 */
export class CreateIdentityAndTenancy1797379200000 implements MigrationInterface {
  name = 'CreateIdentityAndTenancy1797379200000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "users" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "email_normalized" character varying(254) NOT NULL,
        "display_name" character varying(200) NOT NULL,
        "password_hash" text NULL,
        "status" character varying(16) NOT NULL,
        "activation_token_hash" character(64) NULL,
        "activation_expires_at" timestamptz NULL,
        "created_at" timestamptz(3) NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_users_id" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_users_email_normalized" UNIQUE ("email_normalized"),
        CONSTRAINT "UQ_users_activation_token_hash" UNIQUE ("activation_token_hash"),
        CONSTRAINT "CHK_users_status" CHECK ("status" IN ('pending', 'active', 'disabled')),
        CONSTRAINT "CHK_users_active_has_password"
          CHECK ("status" <> 'active' OR "password_hash" IS NOT NULL),
        CONSTRAINT "CHK_users_activation_pair"
          CHECK (("activation_token_hash" IS NULL) = ("activation_expires_at" IS NULL))
      )
    `);

    await queryRunner.query(`
      CREATE TABLE "auth_sessions" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "user_id" uuid NOT NULL,
        "created_at" timestamptz(3) NOT NULL DEFAULT now(),
        "expires_at" timestamptz NOT NULL,
        "last_used_at" timestamptz NULL,
        "revoked_at" timestamptz NULL,
        "revoke_reason" character varying(64) NULL,
        CONSTRAINT "PK_auth_sessions_id" PRIMARY KEY ("id"),
        CONSTRAINT "FK_auth_sessions_user" FOREIGN KEY ("user_id")
          REFERENCES "users" ("id") ON DELETE CASCADE
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "IDX_auth_sessions_user_id" ON "auth_sessions" ("user_id")`,
    );

    await queryRunner.query(`
      CREATE TABLE "refresh_tokens" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "session_id" uuid NOT NULL,
        "token_hash" character(64) NOT NULL,
        "expires_at" timestamptz NOT NULL,
        "created_at" timestamptz(3) NOT NULL DEFAULT now(),
        "used_at" timestamptz NULL,
        CONSTRAINT "PK_refresh_tokens_id" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_refresh_tokens_token_hash" UNIQUE ("token_hash"),
        CONSTRAINT "FK_refresh_tokens_session" FOREIGN KEY ("session_id")
          REFERENCES "auth_sessions" ("id") ON DELETE CASCADE
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "IDX_refresh_tokens_session_id" ON "refresh_tokens" ("session_id")`,
    );

    await queryRunner.query(`
      CREATE TABLE "organizations" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "slug" character varying(63) NOT NULL,
        "name" character varying(200) NOT NULL,
        "created_at" timestamptz(3) NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_organizations_id" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_organizations_slug" UNIQUE ("slug")
      )
    `);

    await queryRunner.query(`
      CREATE TABLE "memberships" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "organization_id" uuid NOT NULL,
        "user_id" uuid NOT NULL,
        "role" character varying(16) NOT NULL,
        "created_at" timestamptz(3) NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_memberships_id" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_memberships_organization_user" UNIQUE ("organization_id", "user_id"),
        CONSTRAINT "CHK_memberships_role"
          CHECK ("role" IN ('owner', 'admin', 'publisher', 'analyst', 'viewer')),
        CONSTRAINT "FK_memberships_organization" FOREIGN KEY ("organization_id")
          REFERENCES "organizations" ("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_memberships_user" FOREIGN KEY ("user_id")
          REFERENCES "users" ("id") ON DELETE RESTRICT
      )
    `);
    await queryRunner.query(`CREATE INDEX "IDX_memberships_user_id" ON "memberships" ("user_id")`);

    await queryRunner.query(`
      CREATE TABLE "applications" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "organization_id" uuid NOT NULL,
        "slug" character varying(63) NOT NULL,
        "name" character varying(200) NOT NULL,
        "registration_enabled" boolean NOT NULL DEFAULT true,
        "default_channel_id" uuid NULL,
        "created_at" timestamptz(3) NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_applications_id" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_applications_organization_slug" UNIQUE ("organization_id", "slug"),
        CONSTRAINT "UQ_applications_id_organization" UNIQUE ("id", "organization_id"),
        CONSTRAINT "FK_applications_organization" FOREIGN KEY ("organization_id")
          REFERENCES "organizations" ("id") ON DELETE RESTRICT
      )
    `);

    await queryRunner.query(`
      CREATE TABLE "channels" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "application_id" uuid NOT NULL,
        "slug" character varying(63) NOT NULL,
        "name" character varying(200) NOT NULL,
        "created_at" timestamptz(3) NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_channels_id" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_channels_application_slug" UNIQUE ("application_id", "slug"),
        CONSTRAINT "UQ_channels_id_application" UNIQUE ("id", "application_id"),
        CONSTRAINT "FK_channels_application" FOREIGN KEY ("application_id")
          REFERENCES "applications" ("id") ON DELETE RESTRICT
      )
    `);

    await queryRunner.query(`
      ALTER TABLE "applications"
        ADD CONSTRAINT "FK_applications_default_channel"
        FOREIGN KEY ("default_channel_id", "id")
        REFERENCES "channels" ("id", "application_id") ON DELETE RESTRICT
    `);

    await queryRunner.query(`
      CREATE TABLE "api_keys" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "organization_id" uuid NOT NULL,
        "application_id" uuid NOT NULL,
        "name" character varying(200) NOT NULL,
        "secret_hash" character(64) NOT NULL,
        "scopes" text[] NOT NULL,
        "expires_at" timestamptz NOT NULL,
        "created_by_user_id" uuid NOT NULL,
        "created_at" timestamptz(3) NOT NULL DEFAULT now(),
        "last_used_at" timestamptz NULL,
        "revoked_at" timestamptz NULL,
        CONSTRAINT "PK_api_keys_id" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_api_keys_scopes" CHECK (
          cardinality("scopes") > 0
          AND "scopes" <@ ARRAY['releases.read', 'releases.write', 'releases.publish']::text[]
        ),
        CONSTRAINT "FK_api_keys_application_organization"
          FOREIGN KEY ("application_id", "organization_id")
          REFERENCES "applications" ("id", "organization_id") ON DELETE RESTRICT,
        CONSTRAINT "FK_api_keys_created_by" FOREIGN KEY ("created_by_user_id")
          REFERENCES "users" ("id") ON DELETE RESTRICT
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "IDX_api_keys_application_id" ON "api_keys" ("application_id")`,
    );

    await queryRunner.query(`
      CREATE TABLE "audit_logs" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "organization_id" uuid NULL,
        "actor_type" character varying(16) NOT NULL,
        "actor_id" uuid NULL,
        "action" character varying(100) NOT NULL,
        "resource_type" character varying(64) NOT NULL,
        "resource_id" uuid NULL,
        "request_id" character varying(128) NULL,
        "details" jsonb NOT NULL DEFAULT '{}'::jsonb,
        "created_at" timestamptz(3) NOT NULL DEFAULT now(),
        CONSTRAINT "PK_audit_logs_id" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_audit_logs_actor_type" CHECK ("actor_type" IN ('user', 'api_key', 'system')),
        CONSTRAINT "FK_audit_logs_organization" FOREIGN KEY ("organization_id")
          REFERENCES "organizations" ("id") ON DELETE RESTRICT
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "IDX_audit_logs_organization_created" ON "audit_logs" ("organization_id", "created_at" DESC, "id" DESC)`,
    );

    await queryRunner.query(`
      CREATE TABLE "system_bootstrap" (
        "id" smallint NOT NULL,
        "user_id" uuid NOT NULL,
        "organization_id" uuid NOT NULL,
        "completed_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_system_bootstrap_id" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_system_bootstrap_singleton" CHECK ("id" = 1),
        CONSTRAINT "FK_system_bootstrap_user" FOREIGN KEY ("user_id")
          REFERENCES "users" ("id") ON DELETE RESTRICT,
        CONSTRAINT "FK_system_bootstrap_organization" FOREIGN KEY ("organization_id")
          REFERENCES "organizations" ("id") ON DELETE RESTRICT
      )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "system_bootstrap"`);
    await queryRunner.query(`DROP TABLE "audit_logs"`);
    await queryRunner.query(`DROP TABLE "api_keys"`);
    await queryRunner.query(
      `ALTER TABLE "applications" DROP CONSTRAINT "FK_applications_default_channel"`,
    );
    await queryRunner.query(`DROP TABLE "channels"`);
    await queryRunner.query(`DROP TABLE "applications"`);
    await queryRunner.query(`DROP TABLE "memberships"`);
    await queryRunner.query(`DROP TABLE "organizations"`);
    await queryRunner.query(`DROP TABLE "refresh_tokens"`);
    await queryRunner.query(`DROP TABLE "auth_sessions"`);
    await queryRunner.query(`DROP TABLE "users"`);
  }
}
