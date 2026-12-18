import { randomUUID } from 'node:crypto';
import type { DataSource, EntityManager } from 'typeorm';
import { ApplicationEntity } from './entities/application.entity';
import { ArtifactEntity } from './entities/artifact.entity';
import { AuditLogEntity } from './entities/audit-log.entity';
import { ReleaseEntity } from './entities/release.entity';

/**
 * The object operations verification needs. The API's S3 storage and the
 * worker's both provide them; integrity is always the server's own SHA-256
 * over stored bytes, never an ETag (ADR 0003).
 */
export interface ArtifactObjectStore {
  /** Size of the object, or null when it does not exist. */
  size(key: string): Promise<number | null>;
  copy(sourceKey: string, destinationKey: string): Promise<void>;
  /** Streams the object and returns its byte length and SHA-256 (hex). */
  digest(key: string): Promise<{ size: number; sha256: string }>;
  delete(key: string): Promise<void>;
}

export type ArtifactRejection = 'upload_missing' | 'size_mismatch' | 'digest_mismatch';

export interface VerificationOptions {
  /** How long a claim holds without renewal; renewed every third of it while working. */
  leaseSeconds: number;
  /** Wait before retrying an artifact whose storage I/O failed. */
  retrySeconds: number;
  /** Most artifacts verified in one run. */
  limit: number;
  now?: () => Date;
  /** Receives error names (never keys' contents or credentials) of failed attempts. */
  onError?: (artifactId: string, error: unknown) => void;
}

export interface VerificationRun {
  finalized: number;
  rejected: number;
  /** Results discarded because the claim was lost (re-claimed, deleted). */
  lost: number;
  /** Attempts that failed on storage I/O and will be retried. */
  retrying: number;
}

interface Claim {
  artifact: ArtifactEntity;
  token: string;
}

type Outcome = keyof VerificationRun;

/**
 * Verifies artifacts whose finalize was requested (ADR 0015), oldest first,
 * one at a time. For each, the upload is copied to a fresh, never-reused
 * object key and hashed there, so the bytes that are finalized can never be
 * written again even though the staging object stays writable. The result
 * commits only while this run still holds the artifact's claim; otherwise its
 * copy is deleted and the result discarded. Safe to run in several workers.
 */
export async function verifyDueArtifacts(
  dataSource: DataSource,
  store: ArtifactObjectStore,
  options: VerificationOptions,
): Promise<VerificationRun> {
  const run: VerificationRun = { finalized: 0, rejected: 0, lost: 0, retrying: 0 };
  const now = options.now ?? (() => new Date());
  for (let index = 0; index < options.limit; index += 1) {
    const claim = await claimNext(dataSource, now(), options.leaseSeconds);
    if (!claim) {
      break;
    }
    const outcome = await withHeartbeat(dataSource, claim, options, now, () =>
      verifyClaimed(dataSource, store, claim, options, now),
    );
    run[outcome] += 1;
  }
  return run;
}

async function claimNext(
  dataSource: DataSource,
  now: Date,
  leaseSeconds: number,
): Promise<Claim | null> {
  return dataSource.transaction(async (manager) => {
    const rows = (await manager.query(
      `SELECT id FROM artifacts
        WHERE status = 'verifying'
          AND (verification_lease_until IS NULL OR verification_lease_until <= $1)
        ORDER BY verification_requested_at
        LIMIT 1
        FOR UPDATE SKIP LOCKED`,
      [now],
    )) as { id: string }[];
    const id = rows[0]?.id;
    if (!id) {
      return null;
    }
    const artifact = await manager.findOneByOrFail(ArtifactEntity, { id });
    const token = randomUUID();
    artifact.verificationToken = token;
    artifact.verificationLeaseUntil = new Date(now.getTime() + leaseSeconds * 1000);
    await manager.save(artifact);
    return { artifact, token };
  });
}

/** Renews the claim while `work` runs, so a slow hash is not re-claimed. */
async function withHeartbeat(
  dataSource: DataSource,
  claim: Claim,
  options: VerificationOptions,
  now: () => Date,
  work: () => Promise<Outcome>,
): Promise<Outcome> {
  const renew = async (): Promise<void> => {
    try {
      await dataSource
        .createQueryBuilder()
        .update(ArtifactEntity)
        .set({ verificationLeaseUntil: new Date(now().getTime() + options.leaseSeconds * 1000) })
        .where('id = :id AND verification_token = :token', {
          id: claim.artifact.id,
          token: claim.token,
        })
        .execute();
    } catch (error) {
      options.onError?.(claim.artifact.id, error);
    }
  };
  const timer = setInterval(() => void renew(), (options.leaseSeconds * 1000) / 3);
  timer.unref();
  try {
    return await work();
  } finally {
    clearInterval(timer);
  }
}

async function verifyClaimed(
  dataSource: DataSource,
  store: ArtifactObjectStore,
  claim: Claim,
  options: VerificationOptions,
  now: () => Date,
): Promise<Outcome> {
  const { artifact } = claim;
  let objectKey: string | null = null;
  try {
    const stagedSize = await store.size(artifact.stagingKey);
    if (stagedSize === null) {
      return await reject(dataSource, claim, 'upload_missing', null);
    }
    if (stagedSize !== artifact.declaredSize) {
      return await reject(dataSource, claim, 'size_mismatch', stagedSize);
    }
    objectKey = `artifacts/${artifact.applicationId}/${artifact.releaseId}/${artifact.id}/${randomUUID()}`;
    await store.copy(artifact.stagingKey, objectKey);
    const measured = await store.digest(objectKey);
    if (measured.size !== artifact.declaredSize || measured.sha256 !== artifact.declaredSha256) {
      await deleteQuietly(store, objectKey, artifact.id, options);
      objectKey = null;
      const reason = measured.size !== artifact.declaredSize ? 'size_mismatch' : 'digest_mismatch';
      return await reject(dataSource, claim, reason, measured.size);
    }
    const outcome = await commitFinalized(dataSource, claim, objectKey, measured, now());
    if (outcome === 'finalized') {
      objectKey = null;
      await deleteQuietly(store, artifact.stagingKey, artifact.id, options);
    }
    return outcome;
  } catch (error) {
    options.onError?.(artifact.id, error);
    await backOff(dataSource, claim, now(), options.retrySeconds).catch((backOffError: unknown) =>
      options.onError?.(artifact.id, backOffError),
    );
    return 'retrying';
  } finally {
    if (objectKey) {
      // Not referenced by any row: the copy of a lost claim or a failed attempt.
      await deleteQuietly(store, objectKey, artifact.id, options);
    }
  }
}

/** Locks release then artifact (the API's order) and checks the claim still holds. */
async function lockClaimed(manager: EntityManager, claim: Claim): Promise<ArtifactEntity | null> {
  await manager
    .getRepository(ReleaseEntity)
    .createQueryBuilder('r')
    .setLock('pessimistic_write')
    .where('r.id = :id', { id: claim.artifact.releaseId })
    .getOne();
  const current = await manager
    .getRepository(ArtifactEntity)
    .createQueryBuilder('a')
    .setLock('pessimistic_write')
    .where('a.id = :id', { id: claim.artifact.id })
    .getOne();
  return current?.status === 'verifying' && current.verificationToken === claim.token
    ? current
    : null;
}

function clearVerification(artifact: ArtifactEntity): void {
  artifact.verificationRequestedAt = null;
  artifact.verificationToken = null;
  artifact.verificationLeaseUntil = null;
}

async function commitFinalized(
  dataSource: DataSource,
  claim: Claim,
  objectKey: string,
  measured: { size: number; sha256: string },
  now: Date,
): Promise<Outcome> {
  return dataSource.transaction(async (manager) => {
    const current = await lockClaimed(manager, claim);
    if (!current) {
      return 'lost';
    }
    current.status = 'finalized';
    current.objectKey = objectKey;
    current.sizeBytes = measured.size;
    current.sha256 = measured.sha256;
    current.finalizedAt = now;
    current.failureReason = null;
    clearVerification(current);
    await manager.save(current);
    await audit(manager, current, 'artifact.finalized', {
      size: measured.size,
      sha256: measured.sha256,
    });
    return 'finalized';
  });
}

async function reject(
  dataSource: DataSource,
  claim: Claim,
  reason: ArtifactRejection,
  actualSize: number | null,
): Promise<Outcome> {
  return dataSource.transaction(async (manager) => {
    const current = await lockClaimed(manager, claim);
    if (!current) {
      return 'lost';
    }
    current.status = 'rejected';
    current.failureReason = reason;
    clearVerification(current);
    await manager.save(current);
    await audit(manager, current, 'artifact.rejected', {
      reason,
      declaredSize: current.declaredSize,
      declaredSha256: current.declaredSha256,
      ...(actualSize === null ? {} : { actualSize }),
    });
    return 'rejected';
  });
}

/** Keeps the claim but lets it expire after `retrySeconds`, so the next run retries. */
async function backOff(
  dataSource: DataSource,
  claim: Claim,
  now: Date,
  retrySeconds: number,
): Promise<void> {
  await dataSource
    .createQueryBuilder()
    .update(ArtifactEntity)
    .set({ verificationLeaseUntil: new Date(now.getTime() + retrySeconds * 1000) })
    .where("id = :id AND verification_token = :token AND status = 'verifying'", {
      id: claim.artifact.id,
      token: claim.token,
    })
    .execute();
}

async function audit(
  manager: EntityManager,
  artifact: ArtifactEntity,
  action: 'artifact.finalized' | 'artifact.rejected',
  details: Record<string, unknown>,
): Promise<void> {
  const application = await manager.findOneByOrFail(ApplicationEntity, {
    id: artifact.applicationId,
  });
  const entry = manager.create(AuditLogEntity, {
    organizationId: application.organizationId,
    applicationId: artifact.applicationId,
    actorType: 'system',
    actorId: null,
    action,
    resourceType: 'artifact',
    resourceId: artifact.id,
    requestId: null,
  });
  entry.details = {
    releaseId: artifact.releaseId,
    target: `${artifact.platform}/${artifact.arch}/${artifact.packageType}`,
    ...details,
  };
  await manager.save(entry);
}

/** Object cleanup is best effort; orphans are left for explicit GC (ADR 0003). */
async function deleteQuietly(
  store: ArtifactObjectStore,
  key: string,
  artifactId: string,
  options: VerificationOptions,
): Promise<void> {
  try {
    await store.delete(key);
  } catch (error) {
    options.onError?.(artifactId, error);
  }
}
