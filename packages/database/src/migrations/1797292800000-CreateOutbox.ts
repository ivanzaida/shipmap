import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateOutbox1797292800000 implements MigrationInterface {
  name = 'CreateOutbox1797292800000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "outbox" (
        "id" uuid NOT NULL,
        "event_type" character varying(255) NOT NULL,
        "payload" jsonb NOT NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "processed_at" timestamptz NULL,
        CONSTRAINT "PK_outbox_id" PRIMARY KEY ("id")
      )
    `);
    await queryRunner.query(`CREATE INDEX "IDX_outbox_processed_at" ON "outbox" ("processed_at")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "IDX_outbox_processed_at"`);
    await queryRunner.query(`DROP TABLE "outbox"`);
  }
}
