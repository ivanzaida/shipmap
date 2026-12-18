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

describeIntegration('release and artifact immutability constraints', () => {
  let dataSource: DataSource;
  let userId: string;
  let appId: string;
  let otherAppId: string;
  let channelId: string;
  let keyId: string;

  const signed = {
    manifest: Buffer.from('{}'),
    digest: 'd'.repeat(64),
    signature: 's'.repeat(86),
  };

  async function draft(version: string, app = appId): Promise<string> {
    return one(
      dataSource,
      `INSERT INTO releases (application_id, version, version_precedence, created_by_type, created_by_id)
       VALUES ($1, $2, $2, 'user', $3) RETURNING id`,
      [app, version, userId],
    );
  }

  async function artifact(releaseId: string, packageType = 'msi', app = appId): Promise<string> {
    return one(
      dataSource,
      `INSERT INTO artifacts (id, release_id, application_id, platform, arch, package_type,
         declared_size, declared_sha256, staging_key)
       VALUES ($1, $2, $3, 'windows', 'x86_64', $4, 10, $5, 'staging/x') RETURNING id`,
      [randomUUID(), releaseId, app, packageType, 'a'.repeat(64)],
    );
  }

  async function requestVerification(artifactId: string): Promise<void> {
    await dataSource.query(
      `UPDATE artifacts SET status = 'verifying', verification_requested_at = now() WHERE id = $1`,
      [artifactId],
    );
  }

  /** What the worker commits after measuring the declared size and digest (ADR 0015). */
  function finalizeVerified(artifactId: string, sha256 = 'a'.repeat(64)): Promise<unknown> {
    return dataSource.query(
      `UPDATE artifacts SET status = 'finalized', object_key = $2, size_bytes = 10, sha256 = $3,
         finalized_at = now(), verification_requested_at = NULL WHERE id = $1`,
      [artifactId, `artifacts/${artifactId}`, sha256],
    );
  }

  async function finalize(artifactId: string): Promise<void> {
    await requestVerification(artifactId);
    await finalizeVerified(artifactId);
  }

  async function publish(releaseId: string): Promise<void> {
    await dataSource.query(
      `UPDATE releases SET status = 'published', manifest = $2, manifest_digest = $3,
         signature = $4, signing_key_id = $5, published_at = now() WHERE id = $1`,
      [releaseId, signed.manifest, signed.digest, signed.signature, keyId],
    );
  }

  beforeAll(async () => {
    dataSource = createAppDataSource(databaseUrl);
    await dataSource.initialize();
    await dataSource.runMigrations();
    userId = await one(
      dataSource,
      `INSERT INTO users (email_normalized, display_name, password_hash, status)
       VALUES ($1, 'Release Tester', 'hash', 'active') RETURNING id`,
      [`${unique('rel')}@example.test`],
    );
    const orgId = await one(
      dataSource,
      `INSERT INTO organizations (slug, name) VALUES ($1, 'Rel') RETURNING id`,
      [unique('rel')],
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
    keyId = await one(
      dataSource,
      `INSERT INTO signing_keys (application_id, key_id, name, public_key, created_by_user_id)
       VALUES ($1, $2, 'k', $3, $4) RETURNING id`,
      [appId, 'f'.repeat(32), 'A'.repeat(43), userId],
    );
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await dataSource.destroy();
    }
  });

  it('rejects equal SemVer precedence within an application', async () => {
    await one(
      dataSource,
      `INSERT INTO releases (application_id, version, version_precedence, created_by_type, created_by_id)
       VALUES ($1, '3.0.0+a', '3.0.0', 'user', $2) RETURNING id`,
      [appId, userId],
    );
    await expect(
      dataSource.query(
        `INSERT INTO releases (application_id, version, version_precedence, created_by_type, created_by_id)
         VALUES ($1, '3.0.0+b', '3.0.0', 'user', $2)`,
        [appId, userId],
      ),
    ).rejects.toThrow(/UQ_releases_application_precedence/);
  });

  it('requires signed content to publish and blocks invalid transitions', async () => {
    const releaseId = await draft('4.0.0');
    await expect(
      dataSource.query(
        `UPDATE releases SET status = 'published', published_at = now() WHERE id = $1`,
        [releaseId],
      ),
    ).rejects.toThrow(/CHK_releases_signed_when_published/);
    await expect(
      dataSource.query(`UPDATE releases SET status = 'revoked', revoked_at = now() WHERE id = $1`, [
        releaseId,
      ]),
    ).rejects.toThrow(/invalid release transition/);
    await publish(releaseId);
    await expect(
      dataSource.query(`UPDATE releases SET status = 'draft' WHERE id = $1`, [releaseId]),
    ).rejects.toThrow(/invalid release transition/);
  });

  it('never lets a published or revoked release change its signed content', async () => {
    const releaseId = await draft('5.0.0');
    await publish(releaseId);
    await expect(
      dataSource.query(`UPDATE releases SET manifest = $2 WHERE id = $1`, [
        releaseId,
        Buffer.from('{"x":1}'),
      ]),
    ).rejects.toThrow(/immutable/);
    await expect(
      dataSource.query(`UPDATE releases SET notes = 'edited' WHERE id = $1`, [releaseId]),
    ).rejects.toThrow(/immutable/);
    await expect(
      dataSource.query(`UPDATE releases SET version = '5.0.1' WHERE id = $1`, [releaseId]),
    ).rejects.toThrow(/immutable/);
    await dataSource.query(
      `UPDATE releases SET status = 'revoked', revoked_at = now(), revoke_reason = 'bad' WHERE id = $1`,
      [releaseId],
    );
    await expect(
      dataSource.query(`UPDATE releases SET revoke_reason = 'changed' WHERE id = $1`, [releaseId]),
    ).rejects.toThrow(/immutable/);
    await expect(
      dataSource.query(`DELETE FROM releases WHERE id = $1`, [releaseId]),
    ).rejects.toThrow(/never deleted/);
  });

  it('freezes artifacts once their release is published', async () => {
    const releaseId = await draft('6.0.0');
    const artifactId = await artifact(releaseId);
    await finalize(artifactId);
    await expect(
      dataSource.query(`UPDATE artifacts SET sha256 = $2 WHERE id = $1`, [
        artifactId,
        'b'.repeat(64),
      ]),
    ).rejects.toThrow(/finalized artifact .* is immutable/);
    await publish(releaseId);
    await expect(artifact(releaseId, 'msix')).rejects.toThrow(/non-draft release/);
    await expect(
      dataSource.query(`DELETE FROM artifacts WHERE id = $1`, [artifactId]),
    ).rejects.toThrow(/non-draft release/);
  });

  it('finalizes artifacts only by verifying their declaration (ADR 0015)', async () => {
    const releaseId = await draft('6.1.0');
    const artifactId = await artifact(releaseId);
    // Never straight from pending, and never with other bytes than declared.
    await expect(finalizeVerified(artifactId)).rejects.toThrow(/only by verifying/);
    await requestVerification(artifactId);
    await expect(finalizeVerified(artifactId, 'b'.repeat(64))).rejects.toThrow(/only by verifying/);
    await expect(
      dataSource.query(`UPDATE artifacts SET declared_sha256 = $2 WHERE id = $1`, [
        artifactId,
        'b'.repeat(64),
      ]),
    ).rejects.toThrow(/cannot be re-declared/);
    await expect(
      dataSource.query(`UPDATE artifacts SET verification_requested_at = NULL WHERE id = $1`, [
        artifactId,
      ]),
    ).rejects.toThrow(/CHK_artifacts_verifying/);
    await expect(
      dataSource.query(
        `UPDATE artifacts SET verification_token = gen_random_uuid() WHERE id = $1`,
        [artifactId],
      ),
    ).rejects.toThrow(/CHK_artifacts_verification_claim/);

    // Publishing waits until every artifact is finalized.
    await expect(publish(releaseId)).rejects.toThrow(/not finalized/);
    await expect(
      dataSource.query(
        `UPDATE artifacts SET status = 'rejected', verification_requested_at = NULL WHERE id = $1`,
        [artifactId],
      ),
    ).rejects.toThrow(/CHK_artifacts_rejected/);
    await dataSource.query(
      `UPDATE artifacts SET status = 'rejected', failure_reason = 'digest_mismatch',
         verification_requested_at = NULL WHERE id = $1`,
      [artifactId],
    );
    await expect(publish(releaseId)).rejects.toThrow(/not finalized/);
    await requestVerification(artifactId);
    await finalizeVerified(artifactId);
    await publish(releaseId);
  });

  it('creates artifacts only as pending', async () => {
    const releaseId = await draft('6.2.0');
    await expect(
      dataSource.query(
        `INSERT INTO artifacts (id, release_id, application_id, platform, arch, package_type,
           declared_size, declared_sha256, staging_key, status, verification_requested_at)
         VALUES ($1, $2, $3, 'windows', 'x86_64', 'msi', 10, $4, 'staging/x', 'verifying', now())`,
        [randomUUID(), releaseId, appId, 'a'.repeat(64)],
      ),
    ).rejects.toThrow(/start pending/);
  });

  it('rejects artifacts whose application differs from their release', async () => {
    const releaseId = await draft('7.0.0');
    await expect(artifact(releaseId, 'msi', otherAppId)).rejects.toThrow(/FK_artifacts_release/);
  });

  it('promotes only published releases into channels of the same application', async () => {
    const draftId = await draft('8.0.0');
    const promote = (releaseId: string, app = appId) =>
      dataSource.query(
        `INSERT INTO channel_releases (channel_id, release_id, application_id, promoted_by_type, promoted_by_id)
         VALUES ($1, $2, $3, 'user', $4)`,
        [channelId, releaseId, app, userId],
      );
    await expect(promote(draftId)).rejects.toThrow(/only published releases/);
    await publish(draftId);
    await promote(draftId);
    await expect(promote(draftId)).rejects.toThrow(/UQ_channel_releases_channel_release/);

    // A published release of one application cannot enter another
    // application's channel, whichever application ID the row claims.
    const foreignChannel = await one(
      dataSource,
      `INSERT INTO channels (application_id, slug, name) VALUES ($1, 'stable', 'Stable') RETURNING id`,
      [otherAppId],
    );
    const intoForeign = (app: string) =>
      dataSource.query(
        `INSERT INTO channel_releases (channel_id, release_id, application_id, promoted_by_type, promoted_by_id)
         VALUES ($1, $2, $3, 'user', $4)`,
        [foreignChannel, draftId, app, userId],
      );
    await expect(intoForeign(appId)).rejects.toThrow(/FK_channel_releases_channel/);
    await expect(intoForeign(otherAppId)).rejects.toThrow(/FK_channel_releases_release/);
  });

  it('rejects publishing with a signing key of another application', async () => {
    const foreignKey = await one(
      dataSource,
      `INSERT INTO signing_keys (application_id, key_id, name, public_key, created_by_user_id)
       VALUES ($1, $2, 'k', $3, $4) RETURNING id`,
      [otherAppId, 'e'.repeat(32), 'B'.repeat(43), userId],
    );
    const releaseId = await draft('9.0.0');
    await expect(
      dataSource.query(
        `UPDATE releases SET status = 'published', manifest = $2, manifest_digest = $3,
           signature = $4, signing_key_id = $5, published_at = now() WHERE id = $1`,
        [releaseId, signed.manifest, signed.digest, signed.signature, foreignKey],
      ),
    ).rejects.toThrow(/FK_releases_signing_key/);
  });
});
