import { createHash, randomUUID } from 'node:crypto';
import {
  BucketAlreadyOwnedByYou,
  CreateBucketCommand,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { AuditService } from './audit/audit.service';
import { createS3Client } from './s3-client';
import { ARTIFACT_STORAGE, type ArtifactStorage } from './storage/artifact-storage';
import { collectStorageGarbage, type GcReport } from './storage/storage-gc';
import {
  TEST_DATABASE_URL,
  TEST_S3,
  startHarness,
  testConfig,
  type Harness,
  type Session,
} from './test-support/integration-harness';

const describeIntegration = TEST_DATABASE_URL && TEST_S3.endpoint ? describe : describe.skip;
const DAY = 24 * 3600;
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

describeIntegration('storage garbage collection (PostgreSQL + S3)', () => {
  let harness: Harness;
  let owner: Session;
  let s3: S3Client;
  let storage: ArtifactStorage;
  let appId: string;
  let releaseId: string;
  const keys = {
    pendingStaging: '',
    verifyingStaging: '',
    verifyingCopy: '',
    finalizedObject: '',
    finalizedStaging: '',
    abandonedStaging: '',
    unreferencedObject: '',
    unknownLayout: '',
    otherApplication: '',
  };

  async function put(key: string, body = 'x'): Promise<void> {
    await s3.send(new PutObjectCommand({ Bucket: TEST_S3.bucket, Key: key, Body: body }));
  }

  async function prepare(packageType: 'msi' | 'nsis' | 'msix', bytes: Buffer) {
    const response = await harness
      .as(owner)
      .post(`/v1/releases/${releaseId}/artifacts/uploads`, {
        platform: 'windows',
        arch: 'x86_64',
        packageType,
        size: bytes.length,
        sha256: sha256(bytes),
      })
      .expect(201);
    const body = response.body as { artifact: { id: string }; upload: { url: string } };
    expect((await fetch(body.upload.url, { method: 'PUT', body: bytes })).status).toBe(200);
    return body.artifact.id;
  }

  async function run(overrides: { apply: boolean; nowOffsetSeconds: number; scoped?: boolean }) {
    return collectStorageGarbage({
      dataSource: harness.dataSource,
      storage,
      audit: new AuditService(),
      now: new Date(Date.now() + overrides.nowOffsetSeconds * 1000),
      graceSeconds: DAY,
      apply: overrides.apply,
      applicationId: overrides.scoped === false ? undefined : appId,
    });
  }

  const orphanKeys = (report: GcReport) =>
    Object.fromEntries(report.orphans.map((orphan) => [orphan.key, orphan.reason]));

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
    storage = harness.app.get<ArtifactStorage>(ARTIFACT_STORAGE);
    await harness.createUser('owner@example.test');
    owner = await harness.login('owner@example.test');
    const orgId = (
      (
        await harness
          .as(owner)
          .post('/v1/organizations', { slug: 'acme', name: 'Acme' })
          .expect(201)
      ).body as { id: string }
    ).id;
    appId = (
      (
        await harness
          .as(owner)
          .post(`/v1/organizations/${orgId}/applications`, { slug: 'desk', name: 'Desk' })
          .expect(201)
      ).body as { id: string }
    ).id;
    releaseId = (
      (
        await harness
          .as(owner)
          .post(`/v1/applications/${appId}/releases`, { version: '1.0.0' })
          .expect(201)
      ).body as { id: string }
    ).id;

    const pendingId = await prepare('nsis', Buffer.from('pending upload'));
    keys.pendingStaging = `staging/${appId}/${releaseId}/${pendingId}`;

    const finalizedId = await prepare('msi', Buffer.from('finalized installer'));
    await harness.as(owner).post(`/v1/artifacts/${finalizedId}/finalize`).expect(202);
    await harness.verifyArtifacts();
    const row = await harness.dataSource.query<{ object_key: string }[]>(
      'SELECT object_key FROM artifacts WHERE id = $1',
      [finalizedId],
    );
    keys.finalizedObject = row[0]?.object_key ?? '';
    expect(keys.finalizedObject).toMatch(/^artifacts\//);

    // Finalize requested, the worker still hashing its copy (ADR 0015).
    const verifyingId = await prepare('msix', Buffer.from('verifying installer'));
    await harness.as(owner).post(`/v1/artifacts/${verifyingId}/finalize`).expect(202);
    keys.verifyingStaging = `staging/${appId}/${releaseId}/${verifyingId}`;
    keys.verifyingCopy = `artifacts/${appId}/${releaseId}/${verifyingId}/${randomUUID()}`;
    await put(keys.verifyingCopy, 'verifying installer');

    // Leftovers a crash or failed cleanup could leave behind.
    keys.finalizedStaging = `staging/${appId}/${releaseId}/${finalizedId}`;
    keys.abandonedStaging = `staging/${appId}/${releaseId}/${randomUUID()}`;
    keys.unreferencedObject = `artifacts/${appId}/${releaseId}/${randomUUID()}/${randomUUID()}`;
    keys.unknownLayout = `staging/${appId}/notes.txt`;
    keys.otherApplication = `staging/${randomUUID()}/${randomUUID()}/${randomUUID()}`;
    await put(keys.finalizedStaging, 'stale staging copy');
    await put(keys.abandonedStaging, 'abandoned');
    await put(keys.unreferencedObject, 'unreferenced bytes');
    await put(keys.unknownLayout);
    await put(keys.otherApplication);
  });

  afterAll(async () => {
    await harness.close();
    s3.destroy();
  });

  it('keeps everything during the grace period', async () => {
    const report = await run({ apply: false, nowOffsetSeconds: 0 });
    expect(report.orphans).toEqual([]);
    expect(report.kept).toEqual({
      referenced: 1,
      pending_upload: 2,
      verifying: 1,
      recent: 3,
      unknown_layout: 1,
    });
  });

  it('reports orphans in a dry run without deleting or auditing', async () => {
    const report = await run({ apply: false, nowOffsetSeconds: 2 * DAY });
    expect(report.dryRun).toBe(true);
    expect(orphanKeys(report)).toEqual({
      [keys.finalizedStaging]: 'staging_of_finalized',
      [keys.abandonedStaging]: 'staging_without_artifact',
      [keys.unreferencedObject]: 'unreferenced_object',
    });
    expect(report.deleted).toBe(0);
    expect(await storage.size(keys.abandonedStaging)).not.toBeNull();
    const audit = await harness.dataSource.query<unknown[]>(
      `SELECT 1 FROM audit_logs WHERE action = 'storage.orphans_deleted'`,
    );
    expect(audit).toHaveLength(0);
  });

  it('deletes only orphans of the scanned application and audits it', async () => {
    const report = await run({ apply: true, nowOffsetSeconds: 2 * DAY });
    expect(report.deleted).toBe(3);
    expect(report.failed).toEqual([]);
    for (const key of [keys.finalizedStaging, keys.abandonedStaging, keys.unreferencedObject]) {
      expect(await storage.size(key)).toBeNull();
    }
    for (const key of [
      keys.pendingStaging,
      keys.verifyingStaging,
      keys.verifyingCopy,
      keys.finalizedObject,
      keys.unknownLayout,
      keys.otherApplication,
    ]) {
      expect(await storage.size(key)).not.toBeNull();
    }
    const audit = await harness.dataSource.query<
      { resource_id: string; actor_type: string; details: { objects: number; bytes: number } }[]
    >(
      `SELECT resource_id, actor_type, details FROM audit_logs
        WHERE action = 'storage.orphans_deleted'`,
    );
    expect(audit).toEqual([
      {
        resource_id: appId,
        actor_type: 'system',
        details: {
          objects: 3,
          bytes: report.deletedBytes,
          graceSeconds: DAY,
        },
      },
    ]);

    // The finalized artifact still downloads with its verified digest.
    expect(await storage.digest(keys.finalizedObject)).toEqual({
      size: Buffer.from('finalized installer').length,
      sha256: sha256(Buffer.from('finalized installer')),
    });
    const again = await run({ apply: true, nowOffsetSeconds: 2 * DAY });
    expect(again.orphans).toEqual([]);
  });
});
