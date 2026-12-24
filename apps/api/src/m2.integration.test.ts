import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { BucketAlreadyOwnedByYou, CreateBucketCommand, type S3Client } from '@aws-sdk/client-s3';
import {
  canonicalJson,
  decodePublicKey,
  decodeSignature,
  signingKeyId,
  verifyManifestSignature,
} from '@shipmap/domain';
import { verifyDueArtifacts, type ArtifactObjectStore } from '@shipmap/database';
import type request from 'supertest';
import { ChannelReleasesService } from './releases/channel-releases.service';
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

interface PublisherKey {
  privateKey: KeyObject;
  publicKey: string;
  keyId: string;
}

function generatePublisherKey(): PublisherKey {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const x = publicKey.export({ format: 'jwk' }).x;
  if (!x) {
    throw new Error('Ed25519 JWK export has no x');
  }
  const raw = decodePublicKey(x);
  if (!raw) {
    throw new Error('Exported Ed25519 key does not decode');
  }
  return { privateKey, publicKey: x, keyId: signingKeyId(raw) };
}

interface Target {
  platform: string;
  arch: string;
  packageType: string;
}

interface ManifestInput {
  applicationId: string;
  releaseId: string;
  version: string;
  artifacts: (Target & { size: number; sha256: string })[];
  issuedAt?: string;
}

function manifestBytes(input: ManifestInput): Buffer {
  const artifacts = [...input.artifacts].sort((a, b) =>
    `${a.platform}/${a.arch}/${a.packageType}` < `${b.platform}/${b.arch}/${b.packageType}`
      ? -1
      : 1,
  );
  return Buffer.from(
    canonicalJson({
      schema: 'shipmap.manifest.v1',
      applicationId: input.applicationId,
      releaseId: input.releaseId,
      version: input.version,
      issuedAt: input.issuedAt ?? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      artifacts,
    }),
    'utf8',
  );
}

function signManifest(key: PublisherKey, bytes: Buffer) {
  return {
    manifest: bytes.toString('base64url'),
    signature: sign(null, bytes, key.privateKey).toString('base64url'),
    keyId: key.keyId,
  };
}

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

interface ReleaseBody {
  id: string;
  version: string;
  status: string;
  artifacts: {
    id: string;
    status: string;
    sha256: string | null;
    size: number | null;
    failureReason: string | null;
    verificationRequestedAt: string | null;
  }[];
  signedManifest: { manifest: string; signature: string; keyId: string } | null;
}

describeIntegration('M2 releases, artifacts and signed publishing (HTTP + PostgreSQL + S3)', () => {
  let harness: Harness;
  let s3: S3Client;
  let alice: Session;
  let bob: Session;
  let appId: string;
  let otherAppId: string;
  let stableChannel: string;
  let betaChannel: string;
  let ciKey: string;
  let readOnlyKey: string;
  let publisherKey: PublisherKey;

  const msi = Buffer.from('M2 test installer for windows x86_64 (msi) '.repeat(64), 'utf8');
  const appImage = Buffer.from('M2 test AppImage for linux x86_64 '.repeat(80), 'utf8');
  const winTarget = { platform: 'windows', arch: 'x86_64', packageType: 'msi' } as const;
  const linuxTarget = { platform: 'linux', arch: 'x86_64', packageType: 'appimage' } as const;

  const ci = () => harness.as(ciKey);

  async function createDraft(version: string, notes = ''): Promise<string> {
    const response = await ci()
      .post(`/v1/applications/${appId}/releases`, { version, notes })
      .expect(201);
    return (response.body as ReleaseBody).id;
  }

  /** Declares, uploads through the presigned URL and finalizes one artifact. */
  async function upload(
    releaseId: string,
    target: Target,
    bytes: Buffer,
    declared: { size?: number; sha256?: string } = {},
  ): Promise<{
    artifactId: string;
    finalize: () => request.Test;
    url: string;
  }> {
    const prepared = await ci()
      .post(`/v1/releases/${releaseId}/artifacts/uploads`, {
        ...target,
        size: declared.size ?? bytes.length,
        sha256: declared.sha256 ?? sha256(bytes),
      })
      .expect(201);
    const body = prepared.body as {
      artifact: { id: string; status: string };
      upload: { method: string; url: string; headers: Record<string, string> };
    };
    expect(body.artifact.status).toBe('pending');
    expect(body.upload.method).toBe('PUT');
    const put = await fetch(body.upload.url, { method: 'PUT', body: bytes });
    expect(put.status).toBe(200);
    return {
      artifactId: body.artifact.id,
      url: body.upload.url,
      finalize: () => ci().post(`/v1/artifacts/${body.artifact.id}/finalize`),
    };
  }

  async function uploadAndFinalize(
    releaseId: string,
    target: Target,
    bytes: Buffer,
  ): Promise<string> {
    const { artifactId, finalize } = await upload(releaseId, target, bytes);
    const requested = await finalize().expect(202);
    expect(requested.body).toMatchObject({
      status: 'verifying',
      sha256: null,
      verificationRequestedAt: expect.any(String) as unknown,
    });
    expect((await harness.verifyArtifacts()).finalized).toBeGreaterThanOrEqual(1);
    expect(await artifactOf(releaseId, artifactId)).toMatchObject({
      status: 'finalized',
      sha256: sha256(bytes),
      size: bytes.length,
      verificationRequestedAt: null,
    });
    return artifactId;
  }

  async function artifactOf(releaseId: string, artifactId: string) {
    const release = (await ci().get(`/v1/releases/${releaseId}`).expect(200)).body as ReleaseBody;
    return release.artifacts.find((artifact) => artifact.id === artifactId);
  }

  /** Every object stored for one artifact, staging copy included. */
  async function objectsOf(artifactId: string): Promise<string[]> {
    const storage = harness.app.get<ArtifactStorage>(ARTIFACT_STORAGE);
    const keys: string[] = [];
    for (const prefix of [`artifacts/${appId}/`, `staging/${appId}/`]) {
      for await (const object of storage.list(prefix)) {
        if (object.key.includes(artifactId)) {
          keys.push(object.key);
        }
      }
    }
    return keys;
  }

  function publishBody(
    releaseId: string,
    version: string,
    overrides: Partial<ManifestInput> = {},
    key = publisherKey,
  ) {
    return signManifest(
      key,
      manifestBytes({
        applicationId: appId,
        releaseId,
        version,
        artifacts: [
          { ...winTarget, size: msi.length, sha256: sha256(msi) },
          { ...linuxTarget, size: appImage.length, sha256: sha256(appImage) },
        ],
        ...overrides,
      }),
    );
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

    harness = await startHarness();
    await harness.createUser('owner@example.test');
    await harness.createUser('intruder@example.test');
    await harness.createUser('publisher@example.test');
    alice = await harness.login('owner@example.test');
    bob = await harness.login('intruder@example.test');

    const orgId = (
      (
        await harness
          .as(alice)
          .post('/v1/organizations', { slug: 'acme', name: 'Acme' })
          .expect(201)
      ).body as { id: string }
    ).id;
    const app = (
      await harness
        .as(alice)
        .post(`/v1/organizations/${orgId}/applications`, { slug: 'desk', name: 'Desk' })
        .expect(201)
    ).body as { id: string; defaultChannelId: string };
    appId = app.id;
    stableChannel = app.defaultChannelId;
    betaChannel = (
      (
        await harness
          .as(alice)
          .post(`/v1/applications/${appId}/channels`, { slug: 'beta', name: 'Beta' })
          .expect(201)
      ).body as { id: string }
    ).id;
    otherAppId = (
      (
        await harness
          .as(alice)
          .post(`/v1/organizations/${orgId}/applications`, { slug: 'other', name: 'Other' })
          .expect(201)
      ).body as { id: string }
    ).id;
    await harness
      .as(alice)
      .post(`/v1/organizations/${orgId}/members`, {
        email: 'publisher@example.test',
        role: 'publisher',
      })
      .expect(201);

    ciKey = (
      (
        await harness
          .as(alice)
          .post(`/v1/applications/${appId}/api-keys`, {
            name: 'ci',
            scopes: ['releases.read', 'releases.write', 'releases.publish'],
            expiresInDays: 30,
          })
          .expect(201)
      ).body as { secret: string }
    ).secret;
    readOnlyKey = (
      (
        await harness
          .as(alice)
          .post(`/v1/applications/${appId}/api-keys`, {
            name: 'reader',
            scopes: ['releases.read'],
            expiresInDays: 30,
          })
          .expect(201)
      ).body as { secret: string }
    ).secret;

    publisherKey = generatePublisherKey();
  }, 120_000);

  afterAll(async () => {
    await harness?.close();
    s3?.destroy();
  });

  afterEach(() => {
    harness.clock.reset();
  });

  describe('signing keys', () => {
    it('registers publisher public keys and rejects bad or duplicate keys', async () => {
      await harness
        .as(alice)
        .post(`/v1/applications/${appId}/signing-keys`, { name: 'bad', publicKey: 'x'.repeat(42) })
        .expect(400);
      const created = await harness
        .as(alice)
        .post(`/v1/applications/${appId}/signing-keys`, {
          name: 'release key',
          publicKey: publisherKey.publicKey,
        })
        .expect(201);
      expect(created.body).toMatchObject({ keyId: publisherKey.keyId, status: 'active' });
      const duplicate = await harness
        .as(alice)
        .post(`/v1/applications/${appId}/signing-keys`, {
          name: 'again',
          publicKey: publisherKey.publicKey,
        })
        .expect(409);
      expect(duplicate.body).toMatchObject({ code: 'signing_key_exists' });
    });

    it('lets only owners/admins with a user session manage keys', async () => {
      const publisher = await harness.login('publisher@example.test');
      const another = generatePublisherKey();
      await harness
        .as(publisher)
        .post(`/v1/applications/${appId}/signing-keys`, { name: 'p', publicKey: another.publicKey })
        .expect(403);
      const viaKey = await ci()
        .post(`/v1/applications/${appId}/signing-keys`, { name: 'p', publicKey: another.publicKey })
        .expect(403);
      expect(viaKey.body).toMatchObject({ code: 'user_credentials_required' });
    });
  });

  describe('drafts', () => {
    it('creates drafts with strict SemVer and rejects equal precedence', async () => {
      await ci().post(`/v1/applications/${appId}/releases`, { version: 'v1.0.0' }).expect(400);
      await ci()
        .post(`/v1/applications/${appId}/releases`, { version: '0.9.0+build.1' })
        .expect(201);
      const duplicate = await ci()
        .post(`/v1/applications/${appId}/releases`, { version: '0.9.0+build.2' })
        .expect(409);
      expect(duplicate.body).toMatchObject({ code: 'version_exists' });
    });

    it('does not overwrite notes that someone else saved meanwhile', async () => {
      const path = `/v1/releases/${await createDraft('0.0.1-notes', 'Спершу')}`;
      type Notes = { notes: string; notesSha256: string };
      const read = async () => (await harness.as(alice).get(path).expect(200)).body as Notes;
      const start = await read();
      expect(start.notesSha256).toBe(createHash('sha256').update('Спершу').digest('hex'));

      const mine = { notes: 'mine', expectedNotesSha256: start.notesSha256 };
      const saved = (await ci().patch(path, mine).expect(200)).body as Notes;
      // The same edit again, as after an answer that got lost.
      await ci().patch(path, mine).expect(200);

      const theirs = { notes: 'theirs', expectedNotesSha256: start.notesSha256 };
      const refused = await harness.as(alice).patch(path, theirs).expect(409);
      expect(refused.body).toMatchObject({
        code: 'notes_changed',
        details: { notes: 'mine', notesSha256: saved.notesSha256 },
      });
      expect((await read()).notes).toBe('mine');

      // Of two edits that start from the same notes at once, one is refused.
      const statuses = await Promise.all(
        ['a', 'b'].map(async (notes) => {
          const edit = { notes, expectedNotesSha256: saved.notesSha256 };
          return (await harness.as(alice).patch(path, edit)).status;
        }),
      );
      expect(statuses.sort()).toEqual([200, 409]);

      // Without the hash the last one to save wins, as before.
      await ci().patch(path, { notes: 'last' }).expect(200);
      expect((await read()).notes).toBe('last');
      await ci().patch(path, { notes: 'x', expectedNotesSha256: 'x' }).expect(400);
    });

    it('enforces API key scopes and application binding', async () => {
      const denied = await harness
        .as(readOnlyKey)
        .post(`/v1/applications/${appId}/releases`, { version: '0.8.0' })
        .expect(403);
      expect(denied.body).toMatchObject({ code: 'insufficient_scope' });
      await harness.as(readOnlyKey).get(`/v1/applications/${appId}/releases`).expect(200);
      const foreign = await ci().get(`/v1/applications/${otherAppId}/releases`).expect(404);
      expect(foreign.body).toMatchObject({ code: 'not_found' });
    });
  });

  describe('happy path: upload, finalize, publish, promote', () => {
    let releaseId: string;

    it('publishes a release whose signed manifest matches its verified artifacts', async () => {
      releaseId = await createDraft('1.0.0');
      await uploadAndFinalize(releaseId, winTarget, msi);
      await uploadAndFinalize(releaseId, linuxTarget, appImage);

      const published = await ci()
        .post(`/v1/releases/${releaseId}/publish`, publishBody(releaseId, '1.0.0'))
        .expect(200);
      const body = published.body as ReleaseBody;
      expect(body.status).toBe('published');
      expect(body.artifacts.map((artifact) => artifact.status)).toEqual(['finalized', 'finalized']);

      // The stored manifest is the exact signed bytes and verifies client-side.
      const fetched = (await harness.as(readOnlyKey).get(`/v1/releases/${releaseId}`).expect(200))
        .body as ReleaseBody;
      const signed = fetched.signedManifest;
      expect(signed?.keyId).toBe(publisherKey.keyId);
      const raw = decodePublicKey(publisherKey.publicKey);
      const signature = decodeSignature(signed?.signature ?? '');
      expect(
        raw &&
          signature &&
          verifyManifestSignature(raw, Buffer.from(signed?.manifest ?? '', 'base64url'), signature),
      ).toBe(true);
    });

    it('freezes published releases and their artifacts', async () => {
      const release = (await ci().get(`/v1/releases/${releaseId}`).expect(200)).body as ReleaseBody;
      const artifactId = release.artifacts[0]?.id ?? '';

      for (const response of [
        await ci().post(`/v1/releases/${releaseId}/artifacts/uploads`, {
          ...winTarget,
          packageType: 'msix',
          size: 10,
          sha256: 'a'.repeat(64),
        }),
        await ci().delete(`/v1/artifacts/${artifactId}`),
        await ci().patch(`/v1/releases/${releaseId}`, { notes: 'edited' }),
        await ci().post(`/v1/releases/${releaseId}/publish`, publishBody(releaseId, '1.0.0')),
      ]) {
        expect(response.status).toBe(409);
        expect(response.body).toMatchObject({ code: 'release_not_draft' });
      }
    });

    it('promotes the same immutable release into channels without re-uploading', async () => {
      const promoted = await ci()
        .post(`/v1/channels/${stableChannel}/releases`, { releaseId })
        .expect(200);
      expect(promoted.body).toMatchObject({
        releaseId,
        releaseStatus: 'published',
        offerable: true,
      });
      await ci().post(`/v1/channels/${stableChannel}/releases`, { releaseId }).expect(200);
      await ci().post(`/v1/channels/${betaChannel}/releases`, { releaseId }).expect(200);
      const listed = (await ci().get(`/v1/channels/${betaChannel}/releases`).expect(200)).body as {
        releaseId: string;
      }[];
      expect(listed.map((entry) => entry.releaseId)).toEqual([releaseId]);
    });

    it('revocation removes the release from every channel offer set', async () => {
      const service = harness.app.get(ChannelReleasesService);
      expect((await service.offerable(stableChannel)).map((r) => r.id)).toContain(releaseId);

      await ci().post(`/v1/releases/${releaseId}/revoke`, { reason: '' }).expect(400);
      const revoked = await ci()
        .post(`/v1/releases/${releaseId}/revoke`, { reason: 'Crash on start' })
        .expect(200);
      expect(revoked.body).toMatchObject({ status: 'revoked', revokeReason: 'Crash on start' });

      expect(await service.offerable(stableChannel)).toEqual([]);
      expect(await service.offerable(betaChannel)).toEqual([]);
      const listed = (await ci().get(`/v1/channels/${stableChannel}/releases`).expect(200))
        .body as { offerable: boolean; releaseStatus: string }[];
      expect(listed).toEqual([
        expect.objectContaining({ releaseStatus: 'revoked', offerable: false }),
      ]);

      const again = await ci()
        .post(`/v1/releases/${releaseId}/revoke`, { reason: 'again' })
        .expect(409);
      expect(again.body).toMatchObject({ code: 'release_not_published' });
      const promote = await ci()
        .post(`/v1/channels/${betaChannel}/releases`, { releaseId })
        .expect(409);
      expect(promote.body).toMatchObject({ code: 'release_not_published' });
    });
  });

  describe('artifact verification', () => {
    it('rejects an upload whose bytes do not match the declared SHA-256', async () => {
      const releaseId = await createDraft('2.0.0');
      const tampered = Buffer.from(msi);
      tampered[10] = tampered[10] === 0x41 ? 0x42 : 0x41;
      const { finalize, artifactId, url } = await upload(releaseId, winTarget, tampered, {
        sha256: sha256(msi),
      });
      const requested = await finalize().expect(202);
      expect(requested.body).toMatchObject({ status: 'verifying' });
      // Repeating finalize while verifying is a no-op.
      await finalize().expect(202);
      const manifest = publishBody(releaseId, '2.0.0', {
        artifacts: [{ ...winTarget, size: msi.length, sha256: sha256(msi) }],
      });

      // Publishing waits for verification, and the target cannot be re-declared meanwhile.
      const early = await ci().post(`/v1/releases/${releaseId}/publish`, manifest).expect(409);
      expect(early.body).toMatchObject({ code: 'artifacts_verifying' });
      const redeclare = await ci()
        .post(`/v1/releases/${releaseId}/artifacts/uploads`, {
          ...winTarget,
          size: msi.length,
          sha256: sha256(msi),
        })
        .expect(409);
      expect(redeclare.body).toMatchObject({ code: 'artifact_verifying' });

      expect(await harness.verifyArtifacts()).toMatchObject({ rejected: 1, finalized: 0 });
      expect(await artifactOf(releaseId, artifactId)).toMatchObject({
        status: 'rejected',
        failureReason: 'digest_mismatch',
        sha256: null,
        verificationRequestedAt: null,
      });
      // The measured copy is deleted; only the staging upload remains.
      expect(await objectsOf(artifactId)).toEqual([`staging/${appId}/${releaseId}/${artifactId}`]);
      const publish = await ci().post(`/v1/releases/${releaseId}/publish`, manifest).expect(409);
      expect(publish.body).toMatchObject({ code: 'artifacts_pending' });

      // A rejected artifact is finalized again after a correct upload.
      expect((await fetch(url, { method: 'PUT', body: msi })).status).toBe(200);
      await finalize().expect(202);
      expect(await harness.verifyArtifacts()).toMatchObject({ finalized: 1 });
      expect(await artifactOf(releaseId, artifactId)).toMatchObject({
        status: 'finalized',
        sha256: sha256(msi),
        failureReason: null,
      });
      await ci().post(`/v1/releases/${releaseId}/publish`, manifest).expect(200);
    });

    it('rejects a size mismatch and a missing upload', async () => {
      const releaseId = await createDraft('2.1.0');
      const short = await upload(releaseId, winTarget, msi.subarray(0, 100), {
        size: 100,
        sha256: sha256(msi),
      });
      // Re-declare a larger size without uploading again.
      await ci()
        .post(`/v1/releases/${releaseId}/artifacts/uploads`, {
          ...winTarget,
          size: 101,
          sha256: sha256(msi),
        })
        .expect(201);
      const sized = await short.finalize().expect(422);
      expect(sized.body).toMatchObject({ code: 'size_mismatch' });
      // The size is checked at once; nothing is left for the worker.
      expect(await artifactOf(releaseId, short.artifactId)).toMatchObject({
        status: 'rejected',
        failureReason: 'size_mismatch',
      });
      expect(await harness.verifyArtifacts()).toMatchObject({ finalized: 0, rejected: 0 });

      const prepared = await ci()
        .post(`/v1/releases/${releaseId}/artifacts/uploads`, {
          ...linuxTarget,
          size: 5,
          sha256: 'b'.repeat(64),
        })
        .expect(201);
      const missing = await ci()
        .post(
          `/v1/artifacts/${(prepared.body as { artifact: { id: string } }).artifact.id}/finalize`,
        )
        .expect(409);
      expect(missing.body).toMatchObject({ code: 'upload_missing' });
    });

    it('rejects declared sizes above the configured limit', async () => {
      const releaseId = await createDraft('2.2.0');
      const response = await ci()
        .post(`/v1/releases/${releaseId}/artifacts/uploads`, {
          ...winTarget,
          size: 1024 * 1024 + 1,
          sha256: 'c'.repeat(64),
        })
        .expect(422);
      expect(response.body).toMatchObject({ code: 'artifact_too_large' });
    });

    it('never replaces a finalized object, even if staging is overwritten', async () => {
      const releaseId = await createDraft('2.3.0');
      const { finalize, url, artifactId } = await upload(releaseId, winTarget, msi);
      await finalize().expect(202);
      await harness.verifyArtifacts();
      // The presigned URL is still valid: write different bytes to staging.
      const evil = Buffer.alloc(msi.length, 0x45);
      expect((await fetch(url, { method: 'PUT', body: evil })).status).toBe(200);
      const again = await finalize().expect(200);
      expect(again.body).toMatchObject({
        id: artifactId,
        status: 'finalized',
        sha256: sha256(msi),
      });

      const objectKey = (await harness.dataSource.query(
        `SELECT object_key FROM artifacts WHERE id = $1`,
        [artifactId],
      )) as { object_key: string }[];
      const storage = harness.app.get<ArtifactStorage>(ARTIFACT_STORAGE);
      expect(await storage.digest(objectKey[0]?.object_key ?? '')).toEqual({
        size: msi.length,
        sha256: sha256(msi),
      });

      const prepared = await ci()
        .post(`/v1/releases/${releaseId}/artifacts/uploads`, {
          ...winTarget,
          size: evil.length,
          sha256: sha256(evil),
        })
        .expect(409);
      expect(prepared.body).toMatchObject({ code: 'artifact_exists' });
    });

    it('hashes its own copy, so staging rewritten during verification cannot slip in', async () => {
      const releaseId = await createDraft('2.5.0');
      const { finalize, url, artifactId } = await upload(releaseId, winTarget, msi);
      await finalize().expect(202);
      const storage = harness.app.get<ArtifactStorage>(ARTIFACT_STORAGE);
      const evil = Buffer.alloc(msi.length, 0x45);
      const racing: ArtifactObjectStore = {
        size: (key) => storage.size(key),
        delete: (key) => storage.delete(key),
        digest: (key) => storage.digest(key),
        copy: async (source, destination) => {
          await storage.copy(source, destination);
          // Overwrite staging right after the copy, before hashing.
          expect((await fetch(url, { method: 'PUT', body: evil })).status).toBe(200);
        },
      };
      const run = await verifyDueArtifacts(harness.dataSource, racing, {
        leaseSeconds: 60,
        retrySeconds: 1,
        limit: 10,
      });
      expect(run).toMatchObject({ finalized: 1 });
      const rows = (await harness.dataSource.query(
        `SELECT object_key FROM artifacts WHERE id = $1`,
        [artifactId],
      )) as { object_key: string }[];
      expect(await storage.digest(rows[0]?.object_key ?? '')).toEqual({
        size: msi.length,
        sha256: sha256(msi),
      });
    });

    it('discards a result when the artifact is deleted or re-claimed during verification', async () => {
      const releaseId = await createDraft('2.6.0');
      const storage = harness.app.get<ArtifactStorage>(ARTIFACT_STORAGE);
      const options = { leaseSeconds: 60, retrySeconds: 1, limit: 1 };

      // Deleted while hashing: the copy is removed and nothing is committed.
      const deleted = await upload(releaseId, winTarget, msi);
      await deleted.finalize().expect(202);
      const deleting: ArtifactObjectStore = {
        size: (key) => storage.size(key),
        copy: (source, destination) => storage.copy(source, destination),
        delete: (key) => storage.delete(key),
        digest: async (key) => {
          await ci().delete(`/v1/artifacts/${deleted.artifactId}`).expect(204);
          return storage.digest(key);
        },
      };
      expect(await verifyDueArtifacts(harness.dataSource, deleting, options)).toMatchObject({
        lost: 1,
      });
      expect(await objectsOf(deleted.artifactId)).toEqual([]);

      // Re-claimed after its lease lapsed: only the new claim may commit.
      const slow = await upload(releaseId, linuxTarget, appImage);
      await slow.finalize().expect(202);
      const reclaiming: ArtifactObjectStore = {
        size: (key) => storage.size(key),
        copy: (source, destination) => storage.copy(source, destination),
        delete: (key) => storage.delete(key),
        digest: async (key) => {
          await harness.dataSource.query(
            `UPDATE artifacts SET verification_token = gen_random_uuid() WHERE id = $1`,
            [slow.artifactId],
          );
          return storage.digest(key);
        },
      };
      expect(await verifyDueArtifacts(harness.dataSource, reclaiming, options)).toMatchObject({
        lost: 1,
      });
      expect(await artifactOf(releaseId, slow.artifactId)).toMatchObject({ status: 'verifying' });
      expect(await objectsOf(slow.artifactId)).toEqual([
        `staging/${appId}/${releaseId}/${slow.artifactId}`,
      ]);
      // A live claim is not taken by another worker until its lease lapses.
      expect(await harness.verifyArtifacts()).toMatchObject({ finalized: 0, lost: 0 });
      harness.clock.advance(61_000);
      try {
        expect(await harness.verifyArtifacts()).toMatchObject({ finalized: 1 });
      } finally {
        harness.clock.reset();
      }
      expect(await artifactOf(releaseId, slow.artifactId)).toMatchObject({
        status: 'finalized',
        sha256: sha256(appImage),
      });
    });

    it('rejects an upload that disappeared before the worker read it', async () => {
      const releaseId = await createDraft('2.7.0');
      const { finalize, artifactId } = await upload(releaseId, winTarget, msi);
      await finalize().expect(202);
      const storage = harness.app.get<ArtifactStorage>(ARTIFACT_STORAGE);
      await storage.delete(`staging/${appId}/${releaseId}/${artifactId}`);
      expect(await harness.verifyArtifacts()).toMatchObject({ rejected: 1 });
      expect(await artifactOf(releaseId, artifactId)).toMatchObject({
        status: 'rejected',
        failureReason: 'upload_missing',
      });
    });

    it('retries after a storage failure instead of rejecting', async () => {
      const releaseId = await createDraft('2.8.0');
      const { finalize, artifactId } = await upload(releaseId, winTarget, msi);
      await finalize().expect(202);
      const storage = harness.app.get<ArtifactStorage>(ARTIFACT_STORAGE);
      const failing: ArtifactObjectStore = {
        size: (key) => storage.size(key),
        copy: (source, destination) => storage.copy(source, destination),
        delete: (key) => storage.delete(key),
        digest: () => Promise.reject(new Error('connection reset')),
      };
      const errors: string[] = [];
      expect(
        await verifyDueArtifacts(harness.dataSource, failing, {
          leaseSeconds: 60,
          retrySeconds: 30,
          limit: 5,
          now: () => harness.clock.now(),
          onError: (_id, error) => errors.push(error instanceof Error ? error.message : ''),
        }),
      ).toMatchObject({ retrying: 1 });
      expect(errors).toEqual(['connection reset']);
      expect(await artifactOf(releaseId, artifactId)).toMatchObject({ status: 'verifying' });
      // The failed attempt's copy is gone, and the retry waits for its delay.
      expect(await objectsOf(artifactId)).toEqual([`staging/${appId}/${releaseId}/${artifactId}`]);
      expect(await harness.verifyArtifacts()).toMatchObject({ finalized: 0 });
      harness.clock.advance(31_000);
      try {
        expect(await harness.verifyArtifacts()).toMatchObject({ finalized: 1 });
      } finally {
        harness.clock.reset();
      }
    });

    it('lets a draft drop a wrong artifact and upload it again', async () => {
      const releaseId = await createDraft('2.4.0');
      const first = await uploadAndFinalize(releaseId, winTarget, appImage);
      await ci().delete(`/v1/artifacts/${first}`).expect(204);
      await uploadAndFinalize(releaseId, winTarget, msi);
      await uploadAndFinalize(releaseId, linuxTarget, appImage);
      await ci()
        .post(`/v1/releases/${releaseId}/publish`, publishBody(releaseId, '2.4.0'))
        .expect(200);
    });
  });

  describe('publish verification', () => {
    let releaseId: string;
    const version = '3.0.0';

    beforeAll(async () => {
      releaseId = await createDraft(version);
      await uploadAndFinalize(releaseId, winTarget, msi);
      await uploadAndFinalize(releaseId, linuxTarget, appImage);
    });

    async function expectRejected(body: object, status: number, code: string): Promise<void> {
      const response = await ci().post(`/v1/releases/${releaseId}/publish`, body).expect(status);
      expect(response.body).toMatchObject({ code });
      const release = (await ci().get(`/v1/releases/${releaseId}`).expect(200)).body as ReleaseBody;
      expect(release.status).toBe('draft');
    }

    it('rejects a signature by an unregistered key', async () => {
      await expectRejected(
        publishBody(releaseId, version, {}, generatePublisherKey()),
        422,
        'unknown_signing_key',
      );
    });

    it('rejects a signature that does not verify', async () => {
      const valid = publishBody(releaseId, version);
      const flipped = Buffer.from(valid.signature, 'base64url');
      flipped[0] = (flipped[0] ?? 0) ^ 0x01;
      await expectRejected(
        { ...valid, signature: flipped.toString('base64url') },
        422,
        'signature_invalid',
      );

      const other = publishBody(releaseId, version, {}, generatePublisherKey());
      await expectRejected({ ...other, keyId: publisherKey.keyId }, 422, 'signature_invalid');
    });

    it('rejects manifest bytes that were changed after signing', async () => {
      const valid = publishBody(releaseId, version);
      const altered = manifestBytes({
        applicationId: appId,
        releaseId,
        version,
        artifacts: [
          { ...winTarget, size: msi.length, sha256: sha256(appImage) },
          { ...linuxTarget, size: appImage.length, sha256: sha256(appImage) },
        ],
      });
      await expectRejected(
        { ...valid, manifest: altered.toString('base64url') },
        422,
        'signature_invalid',
      );
    });

    it('rejects correctly signed but non-canonical bytes', async () => {
      const canonical = manifestBytes({
        applicationId: appId,
        releaseId,
        version,
        artifacts: [
          { ...winTarget, size: msi.length, sha256: sha256(msi) },
          { ...linuxTarget, size: appImage.length, sha256: sha256(appImage) },
        ],
      });
      const pretty = Buffer.from(JSON.stringify(JSON.parse(canonical.toString('utf8')), null, 2));
      await expectRejected(signManifest(publisherKey, pretty), 422, 'non_canonical_manifest');
    });

    it('rejects a manifest with a wrong digest, a wrong target or a missing target', async () => {
      const cases: ManifestInput['artifacts'][] = [
        [
          { ...winTarget, size: msi.length, sha256: sha256(appImage) },
          { ...linuxTarget, size: appImage.length, sha256: sha256(appImage) },
        ],
        [
          { ...winTarget, packageType: 'msix', size: msi.length, sha256: sha256(msi) },
          { ...linuxTarget, size: appImage.length, sha256: sha256(appImage) },
        ],
        [{ ...winTarget, size: msi.length, sha256: sha256(msi) }],
      ];
      for (const artifacts of cases) {
        await expectRejected(
          publishBody(releaseId, version, { artifacts }),
          422,
          'manifest_mismatch',
        );
      }
    });

    it('rejects a manifest signed for another release, version or application', async () => {
      const otherDraft = await createDraft('3.0.1');
      await expectRejected(
        publishBody(releaseId, version, { releaseId: otherDraft }),
        422,
        'manifest_mismatch',
      );
      await expectRejected(publishBody(releaseId, '3.0.1'), 422, 'manifest_mismatch');
      await expectRejected(
        publishBody(releaseId, version, { applicationId: otherAppId }),
        422,
        'manifest_mismatch',
      );
    });

    it('rejects a manifest issued in the future', async () => {
      await expectRejected(
        publishBody(releaseId, version, { issuedAt: '2099-01-01T00:00:00Z' }),
        422,
        'manifest_mismatch',
      );
    });

    it('rejects publishing with a revoked key, then publishes once', async () => {
      const keys = (
        await harness.as(alice).get(`/v1/applications/${appId}/signing-keys`).expect(200)
      ).body as {
        items: { id: string; keyId: string }[];
      };
      const rotated = generatePublisherKey();
      const rotatedKey = (
        await harness
          .as(alice)
          .post(`/v1/applications/${appId}/signing-keys`, {
            name: 'rotated',
            publicKey: rotated.publicKey,
          })
          .expect(201)
      ).body as { id: string };
      await harness.as(alice).post(`/v1/signing-keys/${rotatedKey.id}/revoke`).expect(200);
      await expectRejected(
        publishBody(releaseId, version, {}, rotated),
        422,
        'signing_key_revoked',
      );
      expect(keys.items.map((key) => key.keyId)).toContain(publisherKey.keyId);

      await ci()
        .post(`/v1/releases/${releaseId}/publish`, publishBody(releaseId, version))
        .expect(200);
      const second = await ci()
        .post(`/v1/releases/${releaseId}/publish`, publishBody(releaseId, version))
        .expect(409);
      expect(second.body).toMatchObject({ code: 'release_not_draft' });
    });

    it('requires at least one artifact', async () => {
      const empty = await createDraft('3.1.0');
      const response = await ci()
        .post(`/v1/releases/${empty}/publish`, publishBody(empty, '3.1.0', { releaseId: empty }))
        .expect(409);
      expect(response.body).toMatchObject({ code: 'no_artifacts' });
    });
  });

  describe('tenant isolation for release routes', () => {
    it("hides tenant A's releases, artifacts and channels from tenant B and from foreign API keys", async () => {
      const releaseId = await createDraft('4.0.0');
      const { artifactId } = await upload(releaseId, winTarget, msi);
      const otherOrg = (
        (
          await harness
            .as(bob)
            .post('/v1/organizations', { slug: 'globex', name: 'Globex' })
            .expect(201)
        ).body as { id: string }
      ).id;
      const foreignApp = (
        (
          await harness
            .as(bob)
            .post(`/v1/organizations/${otherOrg}/applications`, { slug: 'gx', name: 'G' })
            .expect(201)
        ).body as { id: string }
      ).id;
      const foreignKey = (
        (
          await harness
            .as(bob)
            .post(`/v1/applications/${foreignApp}/api-keys`, {
              name: 'g',
              scopes: ['releases.read', 'releases.write', 'releases.publish'],
              expiresInDays: 1,
            })
            .expect(201)
        ).body as { secret: string }
      ).secret;

      for (const intruder of [harness.as(bob), harness.as(foreignKey)]) {
        const probes = [
          intruder.get(`/v1/applications/${appId}/releases`),
          intruder.post(`/v1/applications/${appId}/releases`, { version: '9.9.9' }),
          intruder.get(`/v1/releases/${releaseId}`),
          intruder.patch(`/v1/releases/${releaseId}`, { notes: 'x' }),
          intruder.post(`/v1/releases/${releaseId}/artifacts/uploads`, {
            ...linuxTarget,
            size: 1,
            sha256: 'd'.repeat(64),
          }),
          intruder.post(`/v1/artifacts/${artifactId}/finalize`),
          intruder.delete(`/v1/artifacts/${artifactId}`),
          intruder.post(`/v1/releases/${releaseId}/publish`, publishBody(releaseId, '4.0.0')),
          intruder.post(`/v1/releases/${releaseId}/revoke`, { reason: 'x' }),
          intruder.get(`/v1/channels/${stableChannel}/releases`),
          intruder.post(`/v1/channels/${stableChannel}/releases`, { releaseId }),
        ];
        for (const probe of probes) {
          const response = await probe;
          expect(response.status).toBe(404);
          expect(response.body).toMatchObject({ code: 'not_found' });
        }
      }
      await harness.as(bob).get(`/v1/applications/${appId}/signing-keys`).expect(404);

      // Promoting a release of another application in the same tenant is 404 too.
      const foreignChannel = (
        (await harness.as(alice).get(`/v1/applications/${otherAppId}`).expect(200)).body as {
          defaultChannelId: string;
        }
      ).defaultChannelId;
      await harness
        .as(alice)
        .post(`/v1/channels/${foreignChannel}/releases`, { releaseId })
        .expect(404);
    });
  });

  it('audits release operations with the acting principal', async () => {
    const orgId = (
      (await harness.as(alice).get('/v1/me').expect(200)).body as {
        memberships: { organizationId: string; organizationSlug: string }[];
      }
    ).memberships.find((m) => m.organizationSlug === 'acme')?.organizationId;
    const audit = (
      await harness.as(alice).get(`/v1/organizations/${orgId}/audit?limit=100`).expect(200)
    ).body as {
      items: { action: string; actorType: string }[];
    };
    const actions = new Set(audit.items.map((entry) => `${entry.actorType}:${entry.action}`));
    for (const expected of [
      'user:signing_key.registered',
      'user:signing_key.revoked',
      'api_key:release.created',
      'api_key:artifact.upload_prepared',
      'api_key:artifact.verification_requested',
      'system:artifact.finalized',
      'system:artifact.rejected',
      'api_key:artifact.rejected',
      'api_key:artifact.deleted',
      'api_key:release.published',
      'api_key:release.promoted',
      'api_key:release.revoked',
    ]) {
      expect(actions).toContain(expected);
    }
  });
});
