import { randomBytes, randomUUID } from 'node:crypto';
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

describeIntegration('rollout and installation constraints', () => {
  let dataSource: DataSource;
  let userId: string;
  let orgId: string;
  let appId: string;
  let otherAppId: string;
  let channelId: string;
  let otherChannelId: string;
  let keyId: string;
  let otherKeyId: string;
  let versionCounter = 0;

  async function release(
    status: 'draft' | 'published' = 'published',
    app = appId,
  ): Promise<string> {
    versionCounter += 1;
    const version = `20.0.${versionCounter}`;
    const id = await one(
      dataSource,
      `INSERT INTO releases (application_id, version, version_precedence, created_by_type, created_by_id)
       VALUES ($1, $2, $2, 'user', $3) RETURNING id`,
      [app, version, userId],
    );
    if (status === 'published') {
      await dataSource.query(
        `UPDATE releases SET status = 'published', manifest = $2, manifest_digest = $3,
           signature = $4, signing_key_id = $5, published_at = now() WHERE id = $1`,
        [id, Buffer.from('{}'), 'd'.repeat(64), 's'.repeat(86), app === appId ? keyId : otherKeyId],
      );
    }
    return id;
  }

  async function rollout(releaseId: string, channel = channelId, bps = 100): Promise<string> {
    return one(
      dataSource,
      `INSERT INTO rollouts (application_id, channel_id, release_id, status, percentage_bps, cohort_salt,
         created_by_type, created_by_id)
       VALUES ($1, $2, $3, 'running', $4, $5, 'user', $6) RETURNING id`,
      [appId, channel, releaseId, bps, 'A'.repeat(22), userId],
    );
  }

  beforeAll(async () => {
    dataSource = createAppDataSource(databaseUrl);
    await dataSource.initialize();
    await dataSource.runMigrations();
    userId = await one(
      dataSource,
      `INSERT INTO users (email_normalized, display_name, password_hash, status)
       VALUES ($1, 'Rollout Tester', 'hash', 'active') RETURNING id`,
      [`${unique('ro')}@example.test`],
    );
    orgId = await one(
      dataSource,
      `INSERT INTO organizations (slug, name) VALUES ($1, 'Ro') RETURNING id`,
      [unique('ro')],
    );
    appId = await one(
      dataSource,
      `INSERT INTO applications (organization_id, slug, name) VALUES ($1, 'one', 'One') RETURNING id`,
      [orgId],
    );
    otherAppId = await one(
      dataSource,
      `INSERT INTO applications (organization_id, slug, name) VALUES ($1, 'two', 'Two') RETURNING id`,
      [orgId],
    );
    channelId = await one(
      dataSource,
      `INSERT INTO channels (application_id, slug, name) VALUES ($1, 'stable', 'Stable') RETURNING id`,
      [appId],
    );
    otherChannelId = await one(
      dataSource,
      `INSERT INTO channels (application_id, slug, name) VALUES ($1, 'beta', 'Beta') RETURNING id`,
      [appId],
    );
    keyId = await one(
      dataSource,
      `INSERT INTO signing_keys (application_id, key_id, name, public_key, created_by_user_id)
       VALUES ($1, $2, 'k', $3, $4) RETURNING id`,
      [appId, 'c'.repeat(32), 'C'.repeat(43), userId],
    );
    otherKeyId = await one(
      dataSource,
      `INSERT INTO signing_keys (application_id, key_id, name, public_key, created_by_user_id)
       VALUES ($1, $2, 'k', $3, $4) RETURNING id`,
      [otherAppId, 'b'.repeat(32), 'B'.repeat(43), userId],
    );
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await dataSource.destroy();
    }
  });

  it('defaults new channels to private', async () => {
    const rows = (await dataSource.query(`SELECT visibility FROM channels WHERE id = $1`, [
      channelId,
    ])) as { visibility: string }[];
    expect(rows[0]?.visibility).toBe('private');
  });

  it('allows at most one active rollout per channel', async () => {
    const first = await rollout(await release());
    await expect(rollout(await release())).rejects.toThrow(/UQ_rollouts_active_channel/);
    await rollout(await release(), otherChannelId);
    await dataSource.query(
      `UPDATE rollouts SET status = 'cancelled', ended_at = now() WHERE id = $1`,
      [first],
    );
    await rollout(await release());
    await dataSource.query(
      `UPDATE rollouts SET status = 'cancelled', ended_at = now() WHERE status = 'running'`,
    );
  });

  it('starts rollouts only for published releases and only as running', async () => {
    await expect(rollout(await release('draft'))).rejects.toThrow(/published release/);
    await expect(
      dataSource.query(
        `INSERT INTO rollouts (application_id, channel_id, release_id, status, percentage_bps, cohort_salt,
           created_by_type, created_by_id, paused_at)
         VALUES ($1, $2, $3, 'paused', 0, $4, 'user', $5, now())`,
        [appId, channelId, await release(), 'A'.repeat(22), userId],
      ),
    ).rejects.toThrow(/start running/);
  });

  it('never lowers the percentage and freezes paused and terminal rollouts', async () => {
    const id = await rollout(await release(), channelId, 1000);
    await dataSource.query(`UPDATE rollouts SET percentage_bps = 2000 WHERE id = $1`, [id]);
    await expect(
      dataSource.query(`UPDATE rollouts SET percentage_bps = 1500 WHERE id = $1`, [id]),
    ).rejects.toThrow(/cannot decrease/);
    await dataSource.query(
      `UPDATE rollouts SET status = 'paused', paused_at = now() WHERE id = $1`,
      [id],
    );
    await expect(
      dataSource.query(`UPDATE rollouts SET percentage_bps = 3000 WHERE id = $1`, [id]),
    ).rejects.toThrow(/keeps its percentage/);
    await expect(
      dataSource.query(
        `UPDATE rollouts SET status = 'completed', paused_at = NULL, completed_at = now(), percentage_bps = 10000 WHERE id = $1`,
        [id],
      ),
    ).rejects.toThrow(/invalid rollout transition/);
    await dataSource.query(
      `UPDATE rollouts SET status = 'running', paused_at = NULL WHERE id = $1`,
      [id],
    );
    await expect(
      dataSource.query(
        `UPDATE rollouts SET status = 'completed', completed_at = now() WHERE id = $1`,
        [id],
      ),
    ).rejects.toThrow(/CHK_rollouts_completed/);
    await dataSource.query(
      `UPDATE rollouts SET status = 'completed', completed_at = now(), percentage_bps = 10000 WHERE id = $1`,
      [id],
    );
    await expect(
      dataSource.query(
        `UPDATE rollouts SET status = 'running', completed_at = NULL WHERE id = $1`,
        [id],
      ),
    ).rejects.toThrow(/terminal/);
  });

  it('keeps rollouts inside their application', async () => {
    const foreignRelease = await release('published', otherAppId);
    await expect(
      dataSource.query(
        `INSERT INTO rollouts (application_id, channel_id, release_id, status, percentage_bps, cohort_salt,
           created_by_type, created_by_id)
         VALUES ($1, $2, $3, 'running', 0, $4, 'user', $5)`,
        [appId, channelId, foreignRelease, 'A'.repeat(22), userId],
      ),
    ).rejects.toThrow(/FK_rollouts_release/);
  });

  it('never undoes a withdrawal or a baseline approval', async () => {
    const releaseId = await release();
    const entry = await one(
      dataSource,
      `INSERT INTO channel_releases (channel_id, release_id, application_id, promoted_by_type, promoted_by_id, approved_at)
       VALUES ($1, $2, $3, 'user', $4, now()) RETURNING id`,
      [channelId, releaseId, appId, userId],
    );
    await expect(
      dataSource.query(`UPDATE channel_releases SET approved_at = NULL WHERE id = $1`, [entry]),
    ).rejects.toThrow(/approval cannot be undone/);
    await dataSource.query(`UPDATE channel_releases SET withdrawn_at = now() WHERE id = $1`, [
      entry,
    ]);
    await expect(
      dataSource.query(`UPDATE channel_releases SET withdrawn_at = NULL WHERE id = $1`, [entry]),
    ).rejects.toThrow(/withdrawal cannot be undone/);
  });

  it('binds installations to a channel of their own application and organization', async () => {
    const foreignChannel = await one(
      dataSource,
      `INSERT INTO channels (application_id, slug, name) VALUES ($1, 'stable', 'S') RETURNING id`,
      [otherAppId],
    );
    const insert = (channel: string, organization: string) =>
      dataSource.query(
        `INSERT INTO installations (id, application_id, organization_id, channel_id, credential_hash,
           platform, arch, package_type, current_version)
         VALUES ($1, $2, $3, $4, $5, 'windows', 'x86_64', 'msi', '1.0.0')`,
        [randomUUID(), appId, organization, channel, randomBytes(32).toString('hex')],
      );
    await insert(channelId, orgId);
    await expect(insert(foreignChannel, orgId)).rejects.toThrow(/FK_installations_channel/);
    const otherOrg = await one(
      dataSource,
      `INSERT INTO organizations (slug, name) VALUES ($1, 'X') RETURNING id`,
      [unique('x')],
    );
    await expect(insert(channelId, otherOrg)).rejects.toThrow(
      /FK_installations_application_organization/,
    );
  });
});
