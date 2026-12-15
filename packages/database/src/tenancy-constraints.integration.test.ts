import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DataSource } from 'typeorm';
import { createAppDataSource } from './data-source';

const databaseUrl = process.env.TEST_DATABASE_URL ?? '';
const describeIntegration = databaseUrl ? describe : describe.skip;

function unique(prefix: string): string {
  return `${prefix}-${randomBytes(4).toString('hex')}`;
}

async function insertReturningId(
  dataSource: DataSource,
  sql: string,
  parameters: unknown[],
): Promise<string> {
  const rows: unknown = await dataSource.query(sql, parameters);
  if (!Array.isArray(rows) || rows.length !== 1) {
    throw new Error('Expected exactly one inserted row');
  }
  const row: unknown = rows[0];
  if (typeof row !== 'object' || row === null || !('id' in row) || typeof row.id !== 'string') {
    throw new Error('Inserted row has no id');
  }
  return row.id;
}

describeIntegration('identity and tenancy constraints', () => {
  let dataSource: DataSource;
  let userId: string;
  let orgA: string;
  let orgB: string;
  let appA: string;
  let appB: string;

  beforeAll(async () => {
    dataSource = createAppDataSource(databaseUrl);
    await dataSource.initialize();
    await dataSource.runMigrations();

    userId = await insertReturningId(
      dataSource,
      `INSERT INTO users (email_normalized, display_name, password_hash, status)
       VALUES ($1, 'Constraint Tester', 'hash', 'active') RETURNING id`,
      [`${unique('user')}@example.test`],
    );
    orgA = await insertReturningId(
      dataSource,
      `INSERT INTO organizations (slug, name) VALUES ($1, 'A') RETURNING id`,
      [unique('org-a')],
    );
    orgB = await insertReturningId(
      dataSource,
      `INSERT INTO organizations (slug, name) VALUES ($1, 'B') RETURNING id`,
      [unique('org-b')],
    );
    appA = await insertReturningId(
      dataSource,
      `INSERT INTO applications (organization_id, slug, name) VALUES ($1, 'app', 'A') RETURNING id`,
      [orgA],
    );
    appB = await insertReturningId(
      dataSource,
      `INSERT INTO applications (organization_id, slug, name) VALUES ($1, 'app', 'B') RETURNING id`,
      [orgB],
    );
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await dataSource.destroy();
    }
  });

  it('rejects a default channel that belongs to another application', async () => {
    const channelB = await insertReturningId(
      dataSource,
      `INSERT INTO channels (application_id, slug, name) VALUES ($1, 'stable', 'Stable') RETURNING id`,
      [appB],
    );
    await expect(
      dataSource.query(`UPDATE applications SET default_channel_id = $1 WHERE id = $2`, [
        channelB,
        appA,
      ]),
    ).rejects.toThrow(/FK_applications_default_channel/);

    await dataSource.query(`UPDATE applications SET default_channel_id = $1 WHERE id = $2`, [
      channelB,
      appB,
    ]);
  });

  it('rejects an API key whose application belongs to another organization', async () => {
    await expect(
      dataSource.query(
        `INSERT INTO api_keys (organization_id, application_id, name, secret_hash, scopes, expires_at, created_by_user_id)
         VALUES ($1, $2, 'ci', $3, ARRAY['releases.read'], now() + interval '1 day', $4)`,
        [orgA, appB, 'a'.repeat(64), userId],
      ),
    ).rejects.toThrow(/FK_api_keys_application_organization/);
  });

  it('rejects API key scopes outside the allowed set', async () => {
    await expect(
      dataSource.query(
        `INSERT INTO api_keys (organization_id, application_id, name, secret_hash, scopes, expires_at, created_by_user_id)
         VALUES ($1, $2, 'ci', $3, ARRAY['members.manage'], now() + interval '1 day', $4)`,
        [orgA, appA, 'b'.repeat(64), userId],
      ),
    ).rejects.toThrow(/CHK_api_keys_scopes/);
  });

  it('rejects duplicate memberships and unknown roles', async () => {
    await dataSource.query(
      `INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, 'owner')`,
      [orgA, userId],
    );
    await expect(
      dataSource.query(
        `INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, 'viewer')`,
        [orgA, userId],
      ),
    ).rejects.toThrow(/UQ_memberships_organization_user/);
    await expect(
      dataSource.query(
        `INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, 'root')`,
        [orgB, userId],
      ),
    ).rejects.toThrow(/CHK_memberships_role/);
  });

  it('rejects an active user without a password hash', async () => {
    await expect(
      dataSource.query(
        `INSERT INTO users (email_normalized, display_name, status) VALUES ($1, 'x', 'active')`,
        [`${unique('nopw')}@example.test`],
      ),
    ).rejects.toThrow(/CHK_users_active_has_password/);
  });

  it('allows at most one bootstrap record', async () => {
    await expect(
      dataSource.query(
        `INSERT INTO system_bootstrap (id, user_id, organization_id) VALUES (2, $1, $2)`,
        [userId, orgA],
      ),
    ).rejects.toThrow(/CHK_system_bootstrap_singleton/);
  });
});
