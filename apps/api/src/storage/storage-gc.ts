import { ApplicationEntity, ArtifactEntity, type ArtifactStatus } from '@shipmap/database';
import { In, type DataSource } from 'typeorm';
import type { AuditService } from '../audit/audit.service';
import type { ArtifactStorage, StoredObject } from './artifact-storage';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const STAGING_KEY = new RegExp(`^staging/(${UUID})/(${UUID})/(${UUID})$`);
const ARTIFACT_KEY = new RegExp(`^artifacts/(${UUID})/(${UUID})/(${UUID})/(${UUID})$`);

/** The two key layouts the release workflow writes (see ArtifactsService). */
export type StorageKey =
  | { kind: 'staging'; applicationId: string; artifactId: string }
  | { kind: 'artifact'; applicationId: string; artifactId: string };

export function parseStorageKey(key: string): StorageKey | null {
  const staging = STAGING_KEY.exec(key);
  if (staging?.[1] && staging[3]) {
    return { kind: 'staging', applicationId: staging[1], artifactId: staging[3] };
  }
  const artifact = ARTIFACT_KEY.exec(key);
  if (artifact?.[1] && artifact[3]) {
    return { kind: 'artifact', applicationId: artifact[1], artifactId: artifact[3] };
  }
  return null;
}

/** What the database says about the artifact a key names. */
export interface ArtifactRecord {
  status: ArtifactStatus;
  objectKey: string | null;
}

export type OrphanReason =
  'staging_without_artifact' | 'staging_of_finalized' | 'unreferenced_object';

export type KeepReason =
  'referenced' | 'pending_upload' | 'verifying' | 'recent' | 'unknown_layout';

export type Verdict = { keep: true; why: KeepReason } | { keep: false; reason: OrphanReason };

/**
 * Pure decision for one object. Only the two known layouts are ever
 * collected; anything else in the bucket is left alone. The staging object of
 * any artifact that is not finalized is kept: a pending, verifying or
 * rejected artifact may still be verified from it. While an artifact is
 * verifying, every object under its key prefix is kept, since the worker's
 * copy is not referenced until the result commits, however long hashing
 * takes (ADR 0015); a worker that loses its claim deletes its own copy, and
 * a crashed worker's copy becomes collectable once the artifact leaves
 * `verifying`. Objects younger than the grace period are kept too.
 * Finalized objects are only ever written under a fresh random key, so an
 * unreferenced old key can never become referenced.
 */
export function classifyObject(
  object: StoredObject,
  parsed: StorageKey | null,
  record: ArtifactRecord | undefined,
  now: Date,
  graceMs: number,
): Verdict {
  if (!parsed) {
    return { keep: true, why: 'unknown_layout' };
  }
  if (parsed.kind === 'staging') {
    if (record && record.status !== 'finalized') {
      return { keep: true, why: 'pending_upload' };
    }
  } else if (record?.objectKey === object.key) {
    return { keep: true, why: 'referenced' };
  } else if (record?.status === 'verifying') {
    return { keep: true, why: 'verifying' };
  }
  if (now.getTime() - object.lastModified.getTime() < graceMs) {
    return { keep: true, why: 'recent' };
  }
  if (parsed.kind === 'artifact') {
    return { keep: false, reason: 'unreferenced_object' };
  }
  return {
    keep: false,
    reason: record ? 'staging_of_finalized' : 'staging_without_artifact',
  };
}

export interface Orphan extends StoredObject {
  applicationId: string;
  reason: OrphanReason;
}

export interface GcReport {
  dryRun: boolean;
  scanned: number;
  kept: Record<KeepReason, number>;
  orphans: Orphan[];
  deleted: number;
  deletedBytes: number;
  failed: { key: string; error: string }[];
}

export interface GcOptions {
  dataSource: DataSource;
  storage: ArtifactStorage;
  audit: AuditService;
  now: Date;
  graceSeconds: number;
  /** Delete orphans; without it the run only reports them. */
  apply: boolean;
  /** Limit the scan to one application's objects. */
  applicationId?: string;
}

const PAGE = 500;

/**
 * Finds (and with `apply`, deletes) objects no artifact row needs: abandoned
 * staging uploads, staging copies of finalized artifacts and finalized
 * objects whose row is gone. Published bytes are never touched because their
 * rows reference them. Deletions are audited per application.
 */
export async function collectStorageGarbage(options: GcOptions): Promise<GcReport> {
  const report: GcReport = {
    dryRun: !options.apply,
    scanned: 0,
    kept: { referenced: 0, pending_upload: 0, verifying: 0, recent: 0, unknown_layout: 0 },
    orphans: [],
    deleted: 0,
    deletedBytes: 0,
    failed: [],
  };
  const graceMs = options.graceSeconds * 1000;
  const suffix = options.applicationId ? `${options.applicationId}/` : '';
  for (const prefix of [`staging/${suffix}`, `artifacts/${suffix}`]) {
    let batch: StoredObject[] = [];
    for await (const object of options.storage.list(prefix)) {
      batch.push(object);
      if (batch.length >= PAGE) {
        await classifyBatch(options, batch, graceMs, report);
        batch = [];
      }
    }
    await classifyBatch(options, batch, graceMs, report);
  }
  if (options.apply) {
    await deleteOrphans(options, report);
  }
  return report;
}

async function lookupArtifacts(
  dataSource: DataSource,
  ids: string[],
): Promise<Map<string, ArtifactRecord>> {
  if (ids.length === 0) {
    return new Map();
  }
  const rows = await dataSource.getRepository(ArtifactEntity).find({
    select: { id: true, status: true, objectKey: true },
    where: { id: In(ids) },
  });
  return new Map(rows.map((row) => [row.id, { status: row.status, objectKey: row.objectKey }]));
}

async function classifyBatch(
  options: GcOptions,
  batch: StoredObject[],
  graceMs: number,
  report: GcReport,
): Promise<void> {
  const parsed = batch.map((object) => parseStorageKey(object.key));
  const records = await lookupArtifacts(options.dataSource, [
    ...new Set(parsed.flatMap((key) => (key ? [key.artifactId] : []))),
  ]);
  batch.forEach((object, index) => {
    report.scanned += 1;
    const key = parsed[index] ?? null;
    const verdict = classifyObject(
      object,
      key,
      key ? records.get(key.artifactId) : undefined,
      options.now,
      graceMs,
    );
    if (verdict.keep) {
      report.kept[verdict.why] += 1;
    } else if (key) {
      report.orphans.push({ ...object, applicationId: key.applicationId, reason: verdict.reason });
    }
  });
}

async function deleteOrphans(options: GcOptions, report: GcReport): Promise<void> {
  const deletedByApp = new Map<string, { objects: number; bytes: number }>();
  for (let start = 0; start < report.orphans.length; start += PAGE) {
    const page = report.orphans.slice(start, start + PAGE);
    // Re-check against the database right before deleting: a row created or
    // finalized since the scan wins over the earlier verdict.
    const records = await lookupArtifacts(options.dataSource, [
      ...new Set(page.flatMap((orphan) => parseStorageKey(orphan.key)?.artifactId ?? [])),
    ]);
    for (const orphan of page) {
      const key = parseStorageKey(orphan.key);
      const verdict = classifyObject(
        orphan,
        key,
        key ? records.get(key.artifactId) : undefined,
        options.now,
        options.graceSeconds * 1000,
      );
      if (verdict.keep) {
        continue;
      }
      try {
        await options.storage.delete(orphan.key);
      } catch (error) {
        report.failed.push({
          key: orphan.key,
          error: error instanceof Error ? error.name : 'unknown error',
        });
        continue;
      }
      report.deleted += 1;
      report.deletedBytes += orphan.size;
      const totals = deletedByApp.get(orphan.applicationId) ?? { objects: 0, bytes: 0 };
      totals.objects += 1;
      totals.bytes += orphan.size;
      deletedByApp.set(orphan.applicationId, totals);
    }
  }
  await auditDeletions(options, deletedByApp);
}

async function auditDeletions(
  options: GcOptions,
  deletedByApp: Map<string, { objects: number; bytes: number }>,
): Promise<void> {
  if (deletedByApp.size === 0) {
    return;
  }
  const applications = await options.dataSource.getRepository(ApplicationEntity).find({
    select: { id: true, organizationId: true },
    where: { id: In([...deletedByApp.keys()]) },
  });
  const organizationOf = new Map(applications.map((app) => [app.id, app.organizationId]));
  await options.dataSource.transaction(async (manager) => {
    for (const [applicationId, totals] of deletedByApp) {
      await options.audit.record(manager, {
        // Objects of an application that no longer exists have no tenant.
        organizationId: organizationOf.get(applicationId) ?? null,
        applicationId: applicationId,
        actor: { type: 'system', id: null },
        action: 'storage.orphans_deleted',
        resourceType: 'application',
        resourceId: organizationOf.has(applicationId) ? applicationId : null,
        requestId: null,
        details: {
          objects: totals.objects,
          bytes: totals.bytes,
          graceSeconds: options.graceSeconds,
        },
      });
    }
  });
}

export interface ApplicationObjectsPurge {
  objectsDeleted: number;
  bytesDeleted: number;
  objectsFailed: number;
  /** False when listing or any delete failed; `storage:gc` removes leftovers. */
  complete: boolean;
}

const PURGE_CONCURRENCY = 8;

/**
 * Deletes the objects of an application whose rows are already gone
 * (ADR 0019): everything under its staging and artifact prefixes that matches
 * the two layouts the release workflow writes, like `storage:gc`, but without
 * a grace period because no row can refer to them any more and application
 * ids are never reused. Other layouts are left alone. Never call this before
 * the deleting transaction has committed.
 */
export async function purgeApplicationObjects(
  storage: ArtifactStorage,
  applicationId: string,
): Promise<ApplicationObjectsPurge> {
  const result: ApplicationObjectsPurge = {
    objectsDeleted: 0,
    bytesDeleted: 0,
    objectsFailed: 0,
    complete: true,
  };
  const remove = async (objects: StoredObject[]) => {
    const outcomes = await Promise.allSettled(objects.map((object) => storage.delete(object.key)));
    outcomes.forEach((outcome, index) => {
      if (outcome.status === 'fulfilled') {
        result.objectsDeleted += 1;
        result.bytesDeleted += objects[index]?.size ?? 0;
      } else {
        result.objectsFailed += 1;
        result.complete = false;
      }
    });
  };
  for (const prefix of [`staging/${applicationId}/`, `artifacts/${applicationId}/`]) {
    try {
      let batch: StoredObject[] = [];
      for await (const object of storage.list(prefix)) {
        if (parseStorageKey(object.key)?.applicationId !== applicationId) {
          continue;
        }
        batch.push(object);
        if (batch.length >= PURGE_CONCURRENCY) {
          await remove(batch);
          batch = [];
        }
      }
      await remove(batch);
    } catch {
      // Listing failed (storage unreachable): what is left is an orphan.
      result.complete = false;
    }
  }
  return result;
}
