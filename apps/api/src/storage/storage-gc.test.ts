import { randomUUID } from 'node:crypto';
import type { ArtifactStorage, StoredObject } from './artifact-storage';
import { classifyObject, parseStorageKey, purgeApplicationObjects } from './storage-gc';

const app = randomUUID();
const release = randomUUID();
const artifact = randomUUID();
const stagingKey = `staging/${app}/${release}/${artifact}`;
const objectKey = `artifacts/${app}/${release}/${artifact}/${randomUUID()}`;
const now = new Date('2026-12-16T12:00:00Z');
const old = (key: string) => ({ key, size: 10, lastModified: new Date('2026-12-01T00:00:00Z') });
const GRACE = 24 * 3600 * 1000;

describe('parseStorageKey', () => {
  it('recognizes only the two layouts the release workflow writes', () => {
    expect(parseStorageKey(stagingKey)).toEqual({
      kind: 'staging',
      applicationId: app,
      artifactId: artifact,
    });
    expect(parseStorageKey(objectKey)).toEqual({
      kind: 'artifact',
      applicationId: app,
      artifactId: artifact,
    });
    for (const key of [
      `staging/${app}/${release}`,
      `staging/${app}/${release}/${artifact}/extra`,
      `artifacts/${app}/${release}/${artifact}`,
      `artifacts/${app}/${release}/not-a-uuid/${randomUUID()}`,
      `backups/${app}/${release}/${artifact}`,
      `staging/${app.toUpperCase()}/${release}/${artifact}`,
      `/staging/${app}/${release}/${artifact}`,
    ]) {
      expect(parseStorageKey(key)).toBeNull();
    }
  });
});

describe('classifyObject', () => {
  const classify = (key: string, record: Parameters<typeof classifyObject>[2], object = old(key)) =>
    classifyObject(object, parseStorageKey(key), record, now, GRACE);

  it('keeps referenced objects and pending uploads regardless of age', () => {
    expect(classify(objectKey, { status: 'finalized', objectKey })).toEqual({
      keep: true,
      why: 'referenced',
    });
    expect(classify(stagingKey, { status: 'pending', objectKey: null })).toEqual({
      keep: true,
      why: 'pending_upload',
    });
  });

  it('keeps what verification may still read or commit (ADR 0015)', () => {
    for (const status of ['verifying', 'rejected'] as const) {
      expect(classify(stagingKey, { status, objectKey: null })).toEqual({
        keep: true,
        why: 'pending_upload',
      });
    }
    // The worker's copy is unreferenced until its result commits.
    expect(classify(objectKey, { status: 'verifying', objectKey: null })).toEqual({
      keep: true,
      why: 'verifying',
    });
    // A leftover copy of a finished verification is collectable.
    expect(classify(objectKey, { status: 'rejected', objectKey: null })).toEqual({
      keep: false,
      reason: 'unreferenced_object',
    });
  });

  it('never collects keys outside the known layouts', () => {
    expect(classify('notes/readme.txt', undefined)).toEqual({ keep: true, why: 'unknown_layout' });
  });

  it('keeps unreferenced objects inside the grace period', () => {
    const fresh = { key: objectKey, size: 1, lastModified: new Date(now.getTime() - GRACE + 1) };
    expect(classify(objectKey, undefined, fresh)).toEqual({ keep: true, why: 'recent' });
    const due = { ...fresh, lastModified: new Date(now.getTime() - GRACE) };
    expect(classify(objectKey, undefined, due)).toEqual({
      keep: false,
      reason: 'unreferenced_object',
    });
  });

  it('collects old staging and unreferenced objects with the right reason', () => {
    expect(classify(stagingKey, undefined)).toEqual({
      keep: false,
      reason: 'staging_without_artifact',
    });
    expect(classify(stagingKey, { status: 'finalized', objectKey })).toEqual({
      keep: false,
      reason: 'staging_of_finalized',
    });
    // A row that points at a different object does not protect this one.
    expect(classify(objectKey, { status: 'finalized', objectKey: `${objectKey}x` })).toEqual({
      keep: false,
      reason: 'unreferenced_object',
    });
    expect(classify(objectKey, { status: 'pending', objectKey: null })).toEqual({
      keep: false,
      reason: 'unreferenced_object',
    });
  });
});

describe('purgeApplicationObjects', () => {
  function fakeStorage(objects: StoredObject[], failing: Set<string>, listFails = false) {
    const deleted: string[] = [];
    const storage: Pick<ArtifactStorage, 'list' | 'delete'> = {
      async *list(prefix: string) {
        if (listFails) {
          throw new Error('unreachable');
        }
        await Promise.resolve();
        yield* objects.filter((object) => object.key.startsWith(prefix));
      },
      delete(key: string) {
        if (failing.has(key)) {
          return Promise.reject(new Error('denied'));
        }
        deleted.push(key);
        return Promise.resolve();
      },
    };
    return { storage: storage as ArtifactStorage, deleted };
  }

  const otherApp = `staging/${randomUUID()}/${release}/${artifact}`;
  const unknown = `staging/${app}/notes.txt`;

  it('deletes both layouts of the application and nothing else', async () => {
    const { storage, deleted } = fakeStorage(
      [old(stagingKey), old(objectKey), old(otherApp), old(unknown)],
      new Set(),
    );
    await expect(purgeApplicationObjects(storage, app)).resolves.toEqual({
      objectsDeleted: 2,
      bytesDeleted: 20,
      objectsFailed: 0,
      complete: true,
    });
    expect(deleted.sort()).toEqual([objectKey, stagingKey].sort());
  });

  it('reports failed deletes and an unreachable bucket as incomplete', async () => {
    const failed = fakeStorage([old(stagingKey), old(objectKey)], new Set([objectKey]));
    await expect(purgeApplicationObjects(failed.storage, app)).resolves.toEqual({
      objectsDeleted: 1,
      bytesDeleted: 10,
      objectsFailed: 1,
      complete: false,
    });
    const down = fakeStorage([old(stagingKey)], new Set(), true);
    await expect(purgeApplicationObjects(down.storage, app)).resolves.toMatchObject({
      objectsDeleted: 0,
      complete: false,
    });
  });
});
