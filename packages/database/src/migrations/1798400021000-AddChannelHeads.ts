import type { MigrationInterface, QueryRunner } from 'typeorm';

const EVENTS_BEFORE = [
  'release.published',
  'release.revoked',
  'release.withdrawn',
  'rollout.started',
  'rollout.scheduled',
  'rollout.advanced',
  'rollout.paused',
  'rollout.resumed',
  'rollout.completed',
  'rollout.cancelled',
  'rollout.revoked',
];
const EVENTS_AFTER = [...EVENTS_BEFORE, 'channel_head.refresh_needed', 'channel_head.expiring'];
const ALERTS_BEFORE = [
  'rollout.paused',
  'rollout.completed',
  'rollout.stopped',
  'rollout.started',
  'release.revoked',
  'release.published',
  'api_key.expiring',
  'webhook.failing',
];
const ALERTS_AFTER = [...ALERTS_BEFORE, 'channel_head.expiring'];
const list = (values: string[]) => values.map((value) => `'${value}'`).join(', ');

/**
 * ADR 0021: signed, expiring channel heads (`shipmap.head.v1`).
 *
 * - `signing_keys.purpose`: `release` keys sign manifests, `freshness` keys
 *   sign heads; a key never changes purpose and a release can only be
 *   published with a `release` key.
 * - `applications.freshness_mode` (`off`, `monitor`, `enforce`) controls only
 *   what the server offers; clients decide their own policy. Every existing
 *   application starts `off` (no behavior change).
 * - `channel_heads` keeps every accepted head with its exact bytes, as
 *   history for the audit log. Rows are immutable except the stage of the
 *   expiry alert; the current head is the highest sequence of the channel.
 *   They go with their channel.
 * - Webhook endpoints may subscribe to `channel_head.refresh_needed` and
 *   `channel_head.expiring`; members may choose the `channel_head.expiring`
 *   alert.
 */
export class AddChannelHeads1798400021000 implements MigrationInterface {
  name = 'AddChannelHeads1798400021000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "signing_keys"
        ADD COLUMN "purpose" character varying(16) NOT NULL DEFAULT 'release',
        ADD CONSTRAINT "CHK_signing_keys_purpose" CHECK ("purpose" IN ('release', 'freshness'))
    `);
    await queryRunner.query(`
      CREATE FUNCTION shipmap_signing_keys_purpose_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.purpose <> OLD.purpose THEN
          RAISE EXCEPTION 'the purpose of signing key % is fixed', OLD.id USING ERRCODE = 'check_violation';
        END IF;
        RETURN NEW;
      END
      $$
    `);
    await queryRunner.query(`
      CREATE TRIGGER "TRG_signing_keys_purpose_fixed" BEFORE UPDATE OF "purpose" ON "signing_keys"
        FOR EACH ROW EXECUTE FUNCTION shipmap_signing_keys_purpose_fixed()
    `);
    await queryRunner.query(`
      CREATE FUNCTION shipmap_releases_release_key() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.signing_key_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM signing_keys WHERE id = NEW.signing_key_id AND purpose = 'release'
        ) THEN
          RAISE EXCEPTION 'releases are signed by release keys only' USING ERRCODE = 'check_violation';
        END IF;
        RETURN NEW;
      END
      $$
    `);
    await queryRunner.query(`
      CREATE TRIGGER "TRG_releases_release_key" BEFORE INSERT OR UPDATE OF "signing_key_id" ON "releases"
        FOR EACH ROW EXECUTE FUNCTION shipmap_releases_release_key()
    `);

    await queryRunner.query(`
      ALTER TABLE "applications"
        ADD COLUMN "freshness_mode" character varying(16) NOT NULL DEFAULT 'off',
        ADD CONSTRAINT "CHK_applications_freshness_mode"
          CHECK ("freshness_mode" IN ('off', 'monitor', 'enforce'))
    `);

    await queryRunner.query(`
      CREATE TABLE "channel_heads" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "organization_id" uuid NOT NULL,
        "application_id" uuid NOT NULL,
        "channel_id" uuid NOT NULL,
        "channel_slug" character varying(63) NOT NULL,
        "sequence" bigint NOT NULL,
        "document" bytea NOT NULL,
        "document_sha256" character(64) NOT NULL,
        "signatures" jsonb NOT NULL,
        "release_ids" uuid[] NOT NULL,
        "issued_at" timestamptz NOT NULL,
        "expires_at" timestamptz NOT NULL,
        "created_by_type" character varying(16) NOT NULL,
        "created_by_id" uuid NOT NULL,
        "created_at" timestamptz(3) NOT NULL DEFAULT now(),
        "expiry_alert_stage" smallint NOT NULL DEFAULT 0,
        CONSTRAINT "PK_channel_heads_id" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_channel_heads_channel_sequence" UNIQUE ("channel_id", "sequence"),
        CONSTRAINT "CHK_channel_heads_sequence" CHECK ("sequence" BETWEEN 1 AND 9007199254740991),
        CONSTRAINT "CHK_channel_heads_document" CHECK (octet_length("document") <= 16384),
        CONSTRAINT "CHK_channel_heads_digest" CHECK ("document_sha256" ~ '^[0-9a-f]{64}$'),
        CONSTRAINT "CHK_channel_heads_signatures" CHECK (
          jsonb_typeof("signatures") = 'array' AND jsonb_array_length("signatures") BETWEEN 1 AND 2
        ),
        CONSTRAINT "CHK_channel_heads_releases" CHECK (cardinality("release_ids") <= 32),
        CONSTRAINT "CHK_channel_heads_validity" CHECK (
          "expires_at" > "issued_at" AND "expires_at" <= "issued_at" + interval '90 days'
        ),
        CONSTRAINT "CHK_channel_heads_created_by_type" CHECK ("created_by_type" IN ('user', 'api_key')),
        CONSTRAINT "CHK_channel_heads_expiry_alert_stage" CHECK ("expiry_alert_stage" BETWEEN 0 AND 2),
        CONSTRAINT "FK_channel_heads_channel" FOREIGN KEY ("channel_id", "application_id")
          REFERENCES "channels" ("id", "application_id") ON DELETE CASCADE,
        CONSTRAINT "FK_channel_heads_application" FOREIGN KEY ("application_id", "organization_id")
          REFERENCES "applications" ("id", "organization_id") ON DELETE CASCADE
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "IDX_channel_heads_application" ON "channel_heads" ("application_id")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_channel_heads_expiry_alert" ON "channel_heads" ("expires_at") WHERE "expiry_alert_stage" < 2`,
    );
    await queryRunner.query(`
      CREATE FUNCTION shipmap_channel_heads_guard() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.id <> OLD.id OR NEW.organization_id <> OLD.organization_id
           OR NEW.application_id <> OLD.application_id OR NEW.channel_id <> OLD.channel_id
           OR NEW.channel_slug <> OLD.channel_slug OR NEW.sequence <> OLD.sequence
           OR NEW.document <> OLD.document OR NEW.document_sha256 <> OLD.document_sha256
           OR NEW.signatures <> OLD.signatures OR NEW.release_ids <> OLD.release_ids
           OR NEW.issued_at <> OLD.issued_at OR NEW.expires_at <> OLD.expires_at
           OR NEW.created_by_type <> OLD.created_by_type OR NEW.created_by_id <> OLD.created_by_id
           OR NEW.created_at <> OLD.created_at THEN
          RAISE EXCEPTION 'channel head % is immutable', OLD.id USING ERRCODE = 'check_violation';
        END IF;
        IF NEW.expiry_alert_stage < OLD.expiry_alert_stage THEN
          RAISE EXCEPTION 'the expiry alert stage only moves forward' USING ERRCODE = 'check_violation';
        END IF;
        RETURN NEW;
      END
      $$
    `);
    await queryRunner.query(`
      CREATE TRIGGER "TRG_channel_heads_guard" BEFORE UPDATE ON "channel_heads"
        FOR EACH ROW EXECUTE FUNCTION shipmap_channel_heads_guard()
    `);

    await queryRunner.query(`
      ALTER TABLE "webhook_endpoints"
        DROP CONSTRAINT "CHK_webhook_endpoints_event_types",
        ADD CONSTRAINT "CHK_webhook_endpoints_event_types" CHECK (
          cardinality("event_types") > 0 AND "event_types" <@ ARRAY[${list(EVENTS_AFTER)}]::text[]
        )
    `);
    await queryRunner.query(`
      ALTER TABLE "notification_preferences"
        DROP CONSTRAINT "CHK_notification_preferences_alert",
        ADD CONSTRAINT "CHK_notification_preferences_alert" CHECK ("alert" IN (${list(ALERTS_AFTER)}))
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DELETE FROM "notification_preferences" WHERE "alert" NOT IN (${list(ALERTS_BEFORE)})`,
    );
    await queryRunner.query(`
      ALTER TABLE "notification_preferences"
        DROP CONSTRAINT "CHK_notification_preferences_alert",
        ADD CONSTRAINT "CHK_notification_preferences_alert" CHECK ("alert" IN (${list(ALERTS_BEFORE)}))
    `);
    await queryRunner.query(`
      UPDATE "webhook_endpoints"
         SET "event_types" = ARRAY(
           SELECT unnest("event_types") INTERSECT SELECT unnest(ARRAY[${list(EVENTS_BEFORE)}]::text[])
         )
    `);
    await queryRunner.query(`DELETE FROM "webhook_endpoints" WHERE cardinality("event_types") = 0`);
    await queryRunner.query(`
      ALTER TABLE "webhook_endpoints"
        DROP CONSTRAINT "CHK_webhook_endpoints_event_types",
        ADD CONSTRAINT "CHK_webhook_endpoints_event_types" CHECK (
          cardinality("event_types") > 0 AND "event_types" <@ ARRAY[${list(EVENTS_BEFORE)}]::text[]
        )
    `);
    await queryRunner.query(`DROP TABLE "channel_heads"`);
    await queryRunner.query(`DROP FUNCTION shipmap_channel_heads_guard()`);
    await queryRunner.query(`
      ALTER TABLE "applications"
        DROP CONSTRAINT "CHK_applications_freshness_mode",
        DROP COLUMN "freshness_mode"
    `);
    await queryRunner.query(`DROP TRIGGER "TRG_releases_release_key" ON "releases"`);
    await queryRunner.query(`DROP FUNCTION shipmap_releases_release_key()`);
    await queryRunner.query(`DROP TRIGGER "TRG_signing_keys_purpose_fixed" ON "signing_keys"`);
    await queryRunner.query(`DROP FUNCTION shipmap_signing_keys_purpose_fixed()`);
    // Freshness keys would become release keys; refuse rather than widen their power.
    await queryRunner.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM "signing_keys" WHERE "purpose" <> 'release') THEN
          RAISE EXCEPTION 'freshness keys exist; delete them before reverting ADR 0021';
        END IF;
      END $$
    `);
    await queryRunner.query(`
      ALTER TABLE "signing_keys"
        DROP CONSTRAINT "CHK_signing_keys_purpose",
        DROP COLUMN "purpose"
    `);
  }
}
