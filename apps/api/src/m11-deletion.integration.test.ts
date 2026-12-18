import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import {
  BucketAlreadyOwnedByYou,
  CreateBucketCommand,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { canonicalJson, decodePublicKey, signingKeyId } from '@shipmap/domain';
import request from 'supertest';
import {
  APPLICATION_PURGE_TABLES,
  CHANNEL_HANDLED_TABLES,
  ORGANIZATION_HANDLED_TABLES,
} from './deletion/tenant-purge';
import { createS3Client } from './s3-client';
import { ARTIFACT_STORAGE, type ArtifactStorage } from './storage/artifact-storage';
import {
  TEST_DATABASE_URL,
  TEST_S3,
  startHarness,
  testConfig,
  type Harness,
  type Session,
} from './test-support/integration-harness';

const enabled = TEST_DATABASE_URL !== '' && TEST_S3.endpoint !== '';
const describeIntegration = enabled ? describe : describe.skip;
const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

interface App {
  id: string;
  slug: string;
  defaultChannelId: string;
  ciKey: string;
}

interface Client {
  id: string;
  credential: string;
}

/** ADR 0019: deleting channels, applications and organizations. */
describeIntegration('Deleting channels, applications and organizations (PostgreSQL + S3)', () => {
  let harness: Harness;
  let s3: S3Client;
  let storage: ArtifactStorage;
  let owner: Session;
  let admin: Session;
  let publisher: Session;
  let viewer: Session;
  let stranger: Session;
  let ownerId: string;
  let adminId: string;
  let orgId: string;
  let otherOrgId: string;
  let desk: App;
  let theirs: App;
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const publicKeyB64 = publicKey.export({ format: 'jwk' }).x ?? '';
  const raw = decodePublicKey(publicKeyB64);
  if (!raw) {
    throw new Error('test key does not decode');
  }
  const keyId = signingKeyId(raw);

  const count = async (sql: string, parameters: unknown[]): Promise<number> =>
    (await harness.dataSource.query<{ n: number }[]>(sql, parameters))[0]?.n ?? -1;
  const exists = async (key: string): Promise<boolean> => (await storage.size(key)) !== null;
  const put = (key: string, body = 'x') =>
    s3.send(new PutObjectCommand({ Bucket: TEST_S3.bucket, Key: key, Body: body }));

  async function createApp(session: Session, organization: string, slug: string): Promise<App> {
    const app = (
      await harness
        .as(session)
        .post(`/v1/organizations/${organization}/applications`, { slug, name: slug })
        .expect(201)
    ).body as { id: string; defaultChannelId: string };
    await harness
      .as(session)
      .post(`/v1/applications/${app.id}/signing-keys`, { name: 'k', publicKey: publicKeyB64 })
      .expect(201);
    const ciKey = (
      (
        await harness
          .as(session)
          .post(`/v1/applications/${app.id}/api-keys`, {
            name: 'CI',
            scopes: ['releases.read', 'releases.write', 'releases.publish'],
            expiresInDays: 30,
          })
          .expect(201)
      ).body as { secret: string }
    ).secret;
    return { id: app.id, slug, defaultChannelId: app.defaultChannelId, ciKey };
  }

  /** Uploads one MSI to a new release; finalizes it unless `pending`. */
  async function upload(app: App, version: string, pending = false) {
    const ci = harness.as(app.ciKey);
    const releaseId = (
      (await ci.post(`/v1/applications/${app.id}/releases`, { version }).expect(201)).body as {
        id: string;
      }
    ).id;
    const bytes = Buffer.from(`installer ${app.slug} ${version}`);
    const prepared = (
      await ci
        .post(`/v1/releases/${releaseId}/artifacts/uploads`, {
          platform: 'windows',
          arch: 'x86_64',
          packageType: 'msi',
          size: bytes.length,
          sha256: sha256(bytes),
        })
        .expect(201)
    ).body as { artifact: { id: string }; upload: { url: string } };
    expect((await fetch(prepared.upload.url, { method: 'PUT', body: bytes })).status).toBe(200);
    if (pending) {
      return { releaseId, key: `staging/${app.id}/${releaseId}/${prepared.artifact.id}`, bytes };
    }
    await ci.post(`/v1/artifacts/${prepared.artifact.id}/finalize`).expect(202);
    await harness.verifyArtifacts();
    const rows = await harness.dataSource.query<{ object_key: string }[]>(
      'SELECT object_key FROM artifacts WHERE id = $1',
      [prepared.artifact.id],
    );
    return { releaseId, key: rows[0]?.object_key ?? '', bytes };
  }

  async function publish(app: App, version: string) {
    const uploaded = await upload(app, version);
    const manifest = Buffer.from(
      canonicalJson({
        schema: 'shipmap.manifest.v1',
        applicationId: app.id,
        releaseId: uploaded.releaseId,
        version,
        issuedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
        artifacts: [
          {
            platform: 'windows',
            arch: 'x86_64',
            packageType: 'msi',
            size: uploaded.bytes.length,
            sha256: sha256(uploaded.bytes),
          },
        ],
      }),
    );
    await harness
      .as(app.ciKey)
      .post(`/v1/releases/${uploaded.releaseId}/publish`, {
        manifest: manifest.toString('base64url'),
        signature: sign(null, manifest, privateKey).toString('base64url'),
        keyId,
      })
      .expect(200);
    return uploaded;
  }

  async function register(app: App, version = '0.9.0'): Promise<Client> {
    const body = (
      await request(harness.server)
        .post('/v1/client/installations')
        .send({
          applicationId: app.id,
          platform: 'windows',
          arch: 'x86_64',
          packageType: 'msi',
          currentVersion: version,
        })
        .expect(201)
    ).body as { installationId: string; credential: string };
    return { id: body.installationId, credential: body.credential };
  }

  async function report(c: Client, releaseId: string) {
    await harness
      .as(c.credential)
      .post('/v1/client/update-attempts', {
        sdkVersion: '0.1.0',
        reports: [
          {
            attemptId: randomUUID(),
            state: 'update.download.started',
            occurredAt: new Date().toISOString(),
            appVersion: '0.9.0',
            releaseId,
          },
        ],
      })
      .expect(200);
  }

  async function member(email: string, role: string) {
    const id = await harness.createUser(email);
    await harness.as(owner).post(`/v1/organizations/${orgId}/members`, { email, role }).expect(201);
    return { id, session: await harness.login(email) };
  }

  async function createChannel(app: App, slug: string, visibility = 'private'): Promise<string> {
    return (
      (
        await harness
          .as(owner)
          .post(`/v1/applications/${app.id}/channels`, { slug, name: slug, visibility })
          .expect(201)
      ).body as { id: string }
    ).id;
  }

  /** Rows of one application left in every application-owned table. */
  async function rowsOf(applicationId: string): Promise<Record<string, number>> {
    const counts: Record<string, number> = {};
    for (const table of APPLICATION_PURGE_TABLES) {
      const column = table === 'applications' ? 'id' : 'application_id';
      counts[table] = await count(
        `SELECT count(*)::int AS n FROM "${table}" WHERE "${column}" = $1`,
        [applicationId],
      );
    }
    counts.outbox = await count(
      `SELECT count(*)::int AS n FROM outbox WHERE payload->>'applicationId' = $1`,
      [applicationId],
    );
    return counts;
  }

  beforeAll(async () => {
    s3 = createS3Client(testConfig());
    try {
      await s3.send(new CreateBucketCommand({ Bucket: TEST_S3.bucket }));
    } catch (error) {
      if (
        !(error instanceof BucketAlreadyOwnedByYou) &&
        !(error instanceof Error && error.name === 'BucketAlreadyExists')
      ) {
        throw error;
      }
    }
    harness = await startHarness(
      testConfig({ WEBHOOK_ALLOW_PRIVATE_TARGETS: true, WEBHOOK_ALLOW_INSECURE_HTTP: true }),
    );
    storage = harness.app.get<ArtifactStorage>(ARTIFACT_STORAGE);
    ownerId = await harness.createUser('owner@example.test');
    owner = await harness.login('owner@example.test');
    await harness.createUser('stranger@example.test');
    stranger = await harness.login('stranger@example.test');
    orgId = (
      (
        await harness
          .as(owner)
          .post('/v1/organizations', { slug: 'acme', name: 'Acme' })
          .expect(201)
      ).body as { id: string }
    ).id;
    otherOrgId = (
      (
        await harness
          .as(stranger)
          .post('/v1/organizations', { slug: 'other', name: 'Other' })
          .expect(201)
      ).body as { id: string }
    ).id;
    ({ id: adminId, session: admin } = await member('admin@example.test', 'admin'));
    ({ session: publisher } = await member('publisher@example.test', 'publisher'));
    ({ session: viewer } = await member('viewer@example.test', 'viewer'));
    desk = await createApp(owner, orgId, 'desk');
    theirs = await createApp(stranger, otherOrgId, 'theirs');
  }, 60_000);

  afterAll(async () => {
    await harness?.close();
    s3?.destroy();
  });

  it('handles every foreign key into the tables it deletes', async () => {
    const fks = await harness.dataSource.query<
      { name: string; referencing: string; referenced: string; on_delete: string }[]
    >(
      `SELECT c.conname AS name, src.relname AS referencing, dst.relname AS referenced,
              c.confdeltype AS on_delete
         FROM pg_constraint c
         JOIN pg_class src ON src.oid = c.conrelid
         JOIN pg_class dst ON dst.oid = c.confrelid
         JOIN pg_namespace ns ON ns.oid = src.relnamespace
        WHERE c.contype = 'f' AND ns.nspname = 'public'`,
    );
    // CASCADE ('c') and SET NULL ('n') take care of themselves.
    const unhandled = (referenced: readonly string[], handled: readonly string[]) =>
      fks
        .filter((fk) => referenced.includes(fk.referenced) && !['c', 'n'].includes(fk.on_delete))
        .filter((fk) => !handled.includes(fk.referencing))
        .map((fk) => `${fk.name}: ${fk.referencing} -> ${fk.referenced}`);
    expect(unhandled(APPLICATION_PURGE_TABLES, APPLICATION_PURGE_TABLES)).toEqual([]);
    expect(unhandled(['channels'], CHANNEL_HANDLED_TABLES)).toEqual([]);
    expect(
      unhandled(
        ['organizations', 'memberships'],
        [...ORGANIZATION_HANDLED_TABLES, ...APPLICATION_PURGE_TABLES],
      ),
    ).toEqual([]);
  });

  describe('channels', () => {
    let beta: string;
    let moved: Client;
    let stays: Client;
    let rolloutId: string;
    let releaseId: string;

    beforeAll(async () => {
      beta = await createChannel(desk, 'beta');
      ({ releaseId } = await publish(desk, '1.0.0'));
      await harness.as(desk.ciKey).post(`/v1/channels/${beta}/releases`, { releaseId }).expect(200);
      moved = await register(desk);
      stays = await register(desk);
      await harness
        .as(admin)
        .patch(`/v1/installations/${moved.id}`, { channelId: beta })
        .expect(200);
      await harness
        .as(owner)
        .post(`/v1/applications/${desk.id}/incoming-webhooks`, {
          name: 'crash tool',
          eventType: 'crash_spike',
          channelId: beta,
        })
        .expect(201);
      rolloutId = (
        (
          await harness
            .as(desk.ciKey)
            .post(`/v1/channels/${beta}/rollouts`, { releaseId, percentageBps: 500 })
            .expect(201)
        ).body as { id: string }
      ).id;
    });

    it('needs owner or admin, a user session and stays inside the tenant', async () => {
      const path = `/v1/channels/${beta}?confirm=beta`;
      await harness.as(stranger).delete(path).expect(404);
      await harness.as(owner).delete(`/v1/channels/${randomUUID()}?confirm=beta`).expect(404);
      await harness
        .as(owner)
        .delete(`/v1/channels/${theirs.defaultChannelId}?confirm=stable`)
        .expect(404);
      await harness.as(viewer).delete(path).expect(403);
      await harness.as(publisher).delete(path).expect(403);
      const key = await harness.as(desk.ciKey).delete(path).expect(403);
      expect(key.body).toMatchObject({ code: 'user_credentials_required' });
      await request(harness.server).delete(path).expect(401);
      expect(await count('SELECT count(*)::int AS n FROM channels WHERE id = $1', [beta])).toBe(1);
      // The other tenant's default channel was not touched by the probes.
      expect(
        await count('SELECT count(*)::int AS n FROM channels WHERE id = $1', [
          theirs.defaultChannelId,
        ]),
      ).toBe(1);
    });

    it('requires the slug as confirmation', async () => {
      const missing = await harness.as(owner).delete(`/v1/channels/${beta}`).expect(400);
      expect(missing.body).toMatchObject({ code: 'validation_failed' });
      for (const wrong of ['Beta', 'stable', 'beta%20']) {
        const response = await harness
          .as(owner)
          .delete(`/v1/channels/${beta}?confirm=${wrong}`)
          .expect(422);
        expect(response.body).toMatchObject({ code: 'confirmation_mismatch' });
      }
    });

    it('refuses the default channel and a channel with an active rollout', async () => {
      const defaultChannel = await harness
        .as(owner)
        .delete(`/v1/channels/${desk.defaultChannelId}?confirm=stable`)
        .expect(409);
      expect(defaultChannel.body).toMatchObject({ code: 'default_channel' });

      for (const action of ['pause', null]) {
        const active = await harness
          .as(admin)
          .delete(`/v1/channels/${beta}?confirm=beta`)
          .expect(409);
        expect(active.body).toMatchObject({ code: 'active_rollout' });
        if (action) {
          await harness.as(owner).post(`/v1/rollouts/${rolloutId}/${action}`, {}).expect(200);
        }
      }
      expect(await count('SELECT count(*)::int AS n FROM channels WHERE id = $1', [beta])).toBe(1);
    });

    it('moves installations to the default channel and removes what belongs to it', async () => {
      await harness.as(owner).post(`/v1/rollouts/${rolloutId}/cancel`, {}).expect(200);
      const deleted = await harness
        .as(admin)
        .delete(`/v1/channels/${beta}?confirm=beta`)
        .expect(200);
      expect(deleted.body).toEqual({
        id: beta,
        slug: 'beta',
        installationsMoved: 1,
        movedToChannelId: desk.defaultChannelId,
        rolloutsDeleted: 1,
        promotionsDeleted: 1,
        incomingWebhooksDeleted: 1,
      });

      expect(await count('SELECT count(*)::int AS n FROM channels WHERE id = $1', [beta])).toBe(0);
      for (const table of ['rollouts', 'channel_releases', 'incoming_webhooks']) {
        expect(
          await count(`SELECT count(*)::int AS n FROM ${table} WHERE channel_id = $1`, [beta]),
        ).toBe(0);
      }
      expect(
        await count('SELECT count(*)::int AS n FROM rollout_decisions WHERE rollout_id = $1', [
          rolloutId,
        ]),
      ).toBe(0);
      const channels = await harness.dataSource.query<{ id: string; channel_id: string }[]>(
        'SELECT id, channel_id FROM installations WHERE id = ANY($1)',
        [[moved.id, stays.id]],
      );
      expect(channels.map((row) => row.channel_id)).toEqual([
        desk.defaultChannelId,
        desk.defaultChannelId,
      ]);
      // The moved installation keeps working, now from the default channel.
      await harness
        .as(moved.credential)
        .post('/v1/client/updates/check', { currentVersion: '0.9.0' })
        .expect(200);
      // The release stays: it belongs to the application.
      await harness.as(owner).get(`/v1/releases/${releaseId}`).expect(200);
      await harness.as(owner).get(`/v1/channels/${beta}`).expect(404);

      const audit = await harness.dataSource.query<
        { actor_id: string; details: Record<string, unknown> }[]
      >(`SELECT actor_id, details FROM audit_logs WHERE action = 'channel.deleted'`);
      expect(audit).toEqual([
        {
          actor_id: adminId,
          details: expect.objectContaining({
            slug: 'beta',
            visibility: 'private',
            installationsMoved: 1,
            movedToChannelId: desk.defaultChannelId,
          }) as unknown,
        },
      ]);
    });
  });

  describe('applications', () => {
    let doomed: App;
    let client: Client;
    const keys: Record<string, string> = {};
    let theirKey: string;

    beforeAll(async () => {
      doomed = await createApp(owner, orgId, 'doomed');
      const internal = await createChannel(doomed, 'internal');
      const published = await publish(doomed, '2.0.0');
      keys.published = published.key;
      keys.pending = (await upload(doomed, '2.1.0', true)).key;
      keys.leftover = `artifacts/${doomed.id}/${randomUUID()}/${randomUUID()}/${randomUUID()}`;
      keys.unknownLayout = `staging/${doomed.id}/notes.txt`;
      await put(keys.leftover);
      await put(keys.unknownLayout);
      theirKey = (await publish(theirs, '1.0.0')).key;

      await harness
        .as(doomed.ciKey)
        .post(`/v1/channels/${internal}/releases`, { releaseId: published.releaseId })
        .expect(200);
      // A running rollout does not block deleting the application.
      await harness
        .as(doomed.ciKey)
        .post(`/v1/channels/${doomed.defaultChannelId}/rollouts`, {
          releaseId: published.releaseId,
          percentageBps: 1000,
        })
        .expect(201);
      client = await register(doomed);
      await report(client, published.releaseId);
      await harness
        .as(owner)
        .post(`/v1/applications/${doomed.id}/webhooks`, {
          url: 'http://127.0.0.1:9/hook',
          eventTypes: ['release.published'],
        })
        .expect(201);
      await harness
        .as(owner)
        .post(`/v1/applications/${doomed.id}/incoming-webhooks`, {
          name: 'crash tool',
          eventType: 'crash_spike',
          channelId: doomed.defaultChannelId,
        })
        .expect(201);
      await harness
        .as(viewer)
        .put(`/v1/applications/${doomed.id}/notifications/release.published`, { enabled: true })
        .expect(204);
      for (const key of Object.values(keys)) {
        expect(await exists(key)).toBe(true);
      }
    }, 60_000);

    it('needs owner or admin, a user session and stays inside the tenant', async () => {
      const path = `/v1/applications/${doomed.id}?confirm=doomed`;
      await harness.as(stranger).delete(path).expect(404);
      await harness.as(owner).delete(`/v1/applications/${theirs.id}?confirm=theirs`).expect(404);
      await harness.as(owner).delete(`/v1/applications/${randomUUID()}?confirm=x`).expect(404);
      await harness.as(viewer).delete(path).expect(403);
      await harness.as(publisher).delete(path).expect(403);
      await harness.as(doomed.ciKey).delete(path).expect(403);
      // Keys of other applications are refused the same way.
      await harness.as(desk.ciKey).delete(path).expect(403);
      await request(harness.server).delete(path).expect(401);
      await harness.as(owner).delete(`/v1/applications/${doomed.id}`).expect(400);
      const wrong = await harness
        .as(owner)
        .delete(`/v1/applications/${doomed.id}?confirm=desk`)
        .expect(422);
      expect(wrong.body).toMatchObject({ code: 'confirmation_mismatch' });
      expect((await rowsOf(doomed.id)).applications).toBe(1);
      expect(await exists(keys.published ?? '')).toBe(true);
    });

    it('removes every row and object of the application and nothing else', async () => {
      const theirRowsBefore = await rowsOf(theirs.id);
      const deleted = await harness
        .as(admin)
        .delete(`/v1/applications/${doomed.id}?confirm=doomed`)
        .expect(200);
      expect(deleted.body).toEqual({
        id: doomed.id,
        slug: 'doomed',
        removed: {
          channels: 2,
          releases: 2,
          artifacts: 2,
          rollouts: 1,
          installations: 1,
          signingKeys: 1,
          apiKeys: 1,
          webhooks: 1,
          incomingWebhooks: 1,
        },
        storage: {
          objectsDeleted: 3,
          bytesDeleted: expect.any(Number) as number,
          objectsFailed: 0,
          complete: true,
        },
      });

      expect(Object.values(await rowsOf(doomed.id)).every((n) => n === 0)).toBe(true);
      expect(await exists(keys.published ?? '')).toBe(false);
      expect(await exists(keys.pending ?? '')).toBe(false);
      expect(await exists(keys.leftover ?? '')).toBe(false);
      // Like storage:gc, keys outside the known layouts are left alone.
      expect(await exists(keys.unknownLayout ?? '')).toBe(true);

      // Other tenants keep everything.
      expect(await rowsOf(theirs.id)).toEqual(theirRowsBefore);
      expect(await exists(theirKey)).toBe(true);
      expect((await rowsOf(desk.id)).applications).toBe(1);

      // Credentials of the application stop working.
      await harness
        .as(client.credential)
        .post('/v1/client/updates/check', { currentVersion: '0.9.0' })
        .expect(401);
      await harness.as(doomed.ciKey).get(`/v1/applications/${doomed.id}/releases`).expect(401);
      await harness.as(owner).get(`/v1/applications/${doomed.id}`).expect(404);

      // The audit log keeps the history, visible to the organization.
      const audit = (
        await harness.as(owner).get(`/v1/organizations/${orgId}/audit?limit=100`).expect(200)
      ).body as { items: { action: string; resourceId: string | null; details: object }[] };
      const about = audit.items.filter((entry) => entry.resourceId === doomed.id);
      expect(about.map((entry) => entry.action)).toEqual(
        expect.arrayContaining([
          'application.created',
          'application.deleted',
          'storage.application_purged',
        ]),
      );
      expect(about.find((entry) => entry.action === 'application.deleted')?.details).toMatchObject({
        slug: 'doomed',
        channels: ['internal', 'stable'],
        removed: { releases: 2, installations: 1 },
      });
    });

    it('keeps releases undeletable everywhere else', async () => {
      const release = (
        await harness.dataSource.query<{ id: string }[]>(
          'SELECT id FROM releases WHERE application_id = $1 LIMIT 1',
          [theirs.id],
        )
      )[0];
      await expect(
        harness.dataSource.query('DELETE FROM releases WHERE id = $1', [release?.id]),
      ).rejects.toThrow(/releases are never deleted/);
      // The switch is per application: naming another one does not unlock it.
      await expect(
        harness.dataSource.transaction(async (manager) => {
          await manager.query(`SELECT set_config('shipmap.purge_application', $1, true)`, [
            desk.id,
          ]);
          await manager.query('DELETE FROM artifacts WHERE application_id = $1', [theirs.id]);
        }),
      ).rejects.toThrow(/immutable/);
    });
  });

  describe('organizations', () => {
    let apps: App[];
    const objectKeys: string[] = [];

    beforeAll(async () => {
      apps = [desk, await createApp(owner, orgId, 'second')];
      objectKeys.push((await publish(apps[1] as App, '3.0.0')).key);
      const deskKeys = await harness.dataSource.query<{ object_key: string }[]>(
        'SELECT object_key FROM artifacts WHERE application_id = $1',
        [desk.id],
      );
      objectKeys.push(...deskKeys.map((row) => row.object_key));
      await harness.dataSource.query(
        'INSERT INTO system_bootstrap (id, user_id, organization_id) VALUES (1, $1, $2)',
        [ownerId, orgId],
      );
    }, 60_000);

    it('needs the owner and stays inside the tenant', async () => {
      const path = `/v1/organizations/${orgId}?confirm=acme`;
      await harness.as(stranger).delete(path).expect(404);
      await harness.as(owner).delete(`/v1/organizations/${otherOrgId}?confirm=other`).expect(404);
      await harness.as(owner).delete(`/v1/organizations/${randomUUID()}?confirm=x`).expect(404);
      await harness.as(admin).delete(path).expect(403);
      await harness.as(viewer).delete(path).expect(403);
      await harness.as(desk.ciKey).delete(path).expect(403);
      await harness.as(owner).delete(`/v1/organizations/${orgId}`).expect(400);
      const wrong = await harness
        .as(owner)
        .delete(`/v1/organizations/${orgId}?confirm=other`)
        .expect(422);
      expect(wrong.body).toMatchObject({ code: 'confirmation_mismatch' });
      await harness.as(owner).get(`/v1/organizations/${orgId}`).expect(200);
    });

    it('removes applications, memberships and objects; keeps users and audit history', async () => {
      const deleted = await harness
        .as(owner)
        .delete(`/v1/organizations/${orgId}?confirm=acme`)
        .expect(200);
      const body = deleted.body as {
        id: string;
        slug: string;
        membershipsRemoved: number;
        applications: { slug: string; storage: { complete: boolean; objectsDeleted: number } }[];
      };
      expect(body).toMatchObject({ id: orgId, slug: 'acme', membershipsRemoved: 4 });
      expect(body.applications.map((app) => app.slug).sort()).toEqual(['desk', 'second']);
      expect(body.applications.every((app) => app.storage.complete)).toBe(true);

      for (const app of apps) {
        expect(Object.values(await rowsOf(app.id)).every((n) => n === 0)).toBe(true);
      }
      for (const key of objectKeys) {
        expect(await exists(key)).toBe(false);
      }
      expect(
        await count('SELECT count(*)::int AS n FROM organizations WHERE id = $1', [orgId]),
      ).toBe(0);
      expect(
        await count('SELECT count(*)::int AS n FROM memberships WHERE organization_id = $1', [
          orgId,
        ]),
      ).toBe(0);
      expect(
        await count(
          'SELECT count(*)::int AS n FROM notification_preferences WHERE organization_id = $1',
          [orgId],
        ),
      ).toBe(0);

      // Users stay and can still sign in; the organization is gone for them.
      const again = await harness.login('admin@example.test');
      const mine = (await harness.as(again).get('/v1/organizations').expect(200)).body as {
        items: unknown[];
      };
      expect(mine.items).toEqual([]);
      await harness.as(owner).get(`/v1/organizations/${orgId}`).expect(404);
      await harness.as(owner).get(`/v1/organizations/${orgId}/audit`).expect(404);

      // Audit history stays for the operator, ending with the deletion.
      const actions = await harness.dataSource.query<{ action: string }[]>(
        'SELECT action FROM audit_logs WHERE organization_id = $1 ORDER BY created_at, id',
        [orgId],
      );
      expect(actions.map((row) => row.action)).toEqual(
        expect.arrayContaining([
          'organization.created',
          'channel.deleted',
          'application.deleted',
          'organization.deleted',
          'storage.application_purged',
        ]),
      );
      const bootstrap = await harness.dataSource.query<{ organization_id: string | null }[]>(
        'SELECT organization_id FROM system_bootstrap WHERE id = 1',
      );
      expect(bootstrap).toEqual([{ organization_id: null }]);

      // The other tenant is untouched and the slug can be used again.
      await harness.as(stranger).get(`/v1/organizations/${otherOrgId}`).expect(200);
      await harness.as(stranger).get(`/v1/applications/${theirs.id}`).expect(200);
      await harness.as(owner).post('/v1/organizations', { slug: 'acme', name: 'Acme' }).expect(201);
    });
  });
});
