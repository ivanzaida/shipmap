import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DataSource } from 'typeorm';
import { createAppDataSource } from './data-source';

const databaseUrl = process.env.TEST_DATABASE_URL ?? '';
const describeIntegration = databaseUrl ? describe : describe.skip;

const unique = (prefix: string): string => `${prefix}-${randomBytes(4).toString('hex')}`;

async function one(dataSource: DataSource, sql: string, parameters: unknown[]): Promise<string> {
  const rows: unknown = await dataSource.query(sql, parameters);
  const row: unknown = Array.isArray(rows) ? rows[0] : undefined;
  if (typeof row !== 'object' || row === null || !('id' in row) || typeof row.id !== 'string') {
    throw new Error('Expected one row with an id');
  }
  return row.id;
}

/** Database guarantees behind signed channel heads (ADR 0021). */
describeIntegration('channel heads, key purposes and freshness mode constraints', () => {
  let dataSource: DataSource;
  let userId: string;
  let orgId: string;
  let appId: string;
  let channelId: string;

  const signatures = JSON.stringify([{ keyId: 'a'.repeat(32), signature: 'b'.repeat(86) }]);

  function insertHead(
    sequence: number | string,
    overrides: { expiresAt?: string; signatures?: string; document?: Buffer } = {},
  ): Promise<string> {
    return one(
      dataSource,
      `INSERT INTO channel_heads (organization_id, application_id, channel_id, channel_slug, sequence,
         document, document_sha256, signatures, release_ids, issued_at, expires_at,
         created_by_type, created_by_id)
       VALUES ($1, $2, $3, 'stable', $4, $5, $6, $7::jsonb, '{}', '2026-12-18T00:00:00Z', $8,
         'user', $9) RETURNING id`,
      [
        orgId,
        appId,
        channelId,
        sequence,
        overrides.document ?? Buffer.from('{}'),
        'c'.repeat(64),
        overrides.signatures ?? signatures,
        overrides.expiresAt ?? '2027-01-01T00:00:00Z',
        userId,
      ],
    );
  }

  function key(purpose: string): Promise<string> {
    return one(
      dataSource,
      `INSERT INTO signing_keys (application_id, key_id, name, public_key, created_by_user_id, purpose)
       VALUES ($1, $2, 'k', $3, $4, $5) RETURNING id`,
      [appId, randomBytes(16).toString('hex'), 'A'.repeat(43), userId, purpose],
    );
  }

  beforeAll(async () => {
    dataSource = createAppDataSource(databaseUrl);
    await dataSource.initialize();
    await dataSource.runMigrations();
    userId = await one(
      dataSource,
      `INSERT INTO users (email_normalized, display_name, password_hash, status)
       VALUES ($1, 'Head Tester', 'hash', 'active') RETURNING id`,
      [`${unique('head')}@example.test`],
    );
    orgId = await one(
      dataSource,
      `INSERT INTO organizations (slug, name) VALUES ($1, 'Heads') RETURNING id`,
      [unique('head')],
    );
    appId = await one(
      dataSource,
      `INSERT INTO applications (organization_id, slug, name) VALUES ($1, 'one', 'One') RETURNING id`,
      [orgId],
    );
    channelId = await one(
      dataSource,
      `INSERT INTO channels (application_id, slug, name) VALUES ($1, 'stable', 'Stable') RETURNING id`,
      [appId],
    );
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await dataSource.destroy();
    }
  });

  it('starts every application in freshness mode off and refuses unknown modes', async () => {
    const rows = await dataSource.query<{ freshness_mode: string }[]>(
      `SELECT freshness_mode FROM applications WHERE id = $1`,
      [appId],
    );
    expect(rows[0]?.freshness_mode).toBe('off');
    await expect(
      dataSource.query(`UPDATE applications SET freshness_mode = 'strict' WHERE id = $1`, [appId]),
    ).rejects.toThrow(/CHK_applications_freshness_mode/);
  });

  it('defaults keys to release, refuses unknown purposes and never changes a purpose', async () => {
    const release = await one(
      dataSource,
      `INSERT INTO signing_keys (application_id, key_id, name, public_key, created_by_user_id)
       VALUES ($1, $2, 'k', $3, $4) RETURNING id`,
      [appId, randomBytes(16).toString('hex'), 'A'.repeat(43), userId],
    );
    const rows = await dataSource.query<{ purpose: string }[]>(
      `SELECT purpose FROM signing_keys WHERE id = $1`,
      [release],
    );
    expect(rows[0]?.purpose).toBe('release');
    await expect(key('timestamp')).rejects.toThrow(/CHK_signing_keys_purpose/);
    await expect(
      dataSource.query(`UPDATE signing_keys SET purpose = 'freshness' WHERE id = $1`, [release]),
    ).rejects.toThrow(/purpose of signing key/);
  });

  it('publishes releases only with release keys', async () => {
    const freshness = await key('freshness');
    const release = await key('release');
    const draft = await one(
      dataSource,
      `INSERT INTO releases (application_id, version, version_precedence, created_by_type, created_by_id)
       VALUES ($1, $2, $2, 'user', $3) RETURNING id`,
      [appId, `9.${Date.now() % 1000}.0`, userId],
    );
    const publish = (signingKey: string) =>
      dataSource.query(`UPDATE releases SET signing_key_id = $2 WHERE id = $1`, [
        draft,
        signingKey,
      ]);
    await expect(publish(freshness)).rejects.toThrow(/release keys only/);
    await publish(release);
  });

  it('keeps heads unique per channel sequence, bounded and immutable', async () => {
    const id = await insertHead(1);
    await expect(insertHead(1)).rejects.toThrow(/UQ_channel_heads_channel_sequence/);
    await expect(insertHead(0)).rejects.toThrow(/CHK_channel_heads_sequence/);
    await expect(insertHead('9007199254740992')).rejects.toThrow(/CHK_channel_heads_sequence/);
    await expect(insertHead(2, { expiresAt: '2027-03-19T00:00:00Z' })).rejects.toThrow(
      /CHK_channel_heads_validity/,
    );
    await expect(insertHead(3, { expiresAt: '2026-12-18T00:00:00Z' })).rejects.toThrow(
      /CHK_channel_heads_validity/,
    );
    await expect(insertHead(4, { signatures: '[]' })).rejects.toThrow(
      /CHK_channel_heads_signatures/,
    );
    await expect(insertHead(5, { document: Buffer.alloc(16 * 1024 + 1) })).rejects.toThrow(
      /CHK_channel_heads_document/,
    );

    await expect(
      dataSource.query(
        `UPDATE channel_heads SET expires_at = expires_at + interval '1 day' WHERE id = $1`,
        [id],
      ),
    ).rejects.toThrow(/immutable/);
    await expect(
      dataSource.query(`UPDATE channel_heads SET document = $2 WHERE id = $1`, [
        id,
        Buffer.from('{"x":1}'),
      ]),
    ).rejects.toThrow(/immutable/);
    await dataSource.query(`UPDATE channel_heads SET expiry_alert_stage = 2 WHERE id = $1`, [id]);
    await expect(
      dataSource.query(`UPDATE channel_heads SET expiry_alert_stage = 1 WHERE id = $1`, [id]),
    ).rejects.toThrow(/only moves forward/);
  });

  it('removes heads with their channel', async () => {
    const other = await one(
      dataSource,
      `INSERT INTO channels (application_id, slug, name) VALUES ($1, $2, 'Gone') RETURNING id`,
      [appId, unique('gone')],
    );
    await one(
      dataSource,
      `INSERT INTO channel_heads (organization_id, application_id, channel_id, channel_slug, sequence,
         document, document_sha256, signatures, release_ids, issued_at, expires_at,
         created_by_type, created_by_id)
       VALUES ($1, $2, $3, 'gone', 1, '\\x7b7d', $4, $5::jsonb, '{}', now(), now() + interval '1 day',
         'user', $6) RETURNING id`,
      [orgId, appId, other, 'c'.repeat(64), signatures, userId],
    );
    await dataSource.query(`DELETE FROM channels WHERE id = $1`, [other]);
    const left = await dataSource.query<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM channel_heads WHERE channel_id = $1`,
      [other],
    );
    expect(left[0]?.n).toBe(0);
  });

  it('accepts the new webhook events and alert', async () => {
    await dataSource.query(
      `INSERT INTO webhook_endpoints (application_id, organization_id, url, secret, event_types, created_by_user_id)
       VALUES ($1, $2, 'https://ci.example.test/hook', $3, ARRAY['channel_head.refresh_needed', 'channel_head.expiring'], $4)`,
      [appId, orgId, 'x'.repeat(43), userId],
    );
    await dataSource.query(
      `INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, 'owner')`,
      [orgId, userId],
    );
    await dataSource.query(
      `INSERT INTO notification_preferences (user_id, organization_id, application_id, alert, enabled)
       VALUES ($1, $2, $3, 'channel_head.expiring', false)`,
      [userId, orgId, appId],
    );
  });
});
