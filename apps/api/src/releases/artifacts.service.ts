import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type {
  Artifact,
  PrepareArtifactUploadRequest,
  PrepareArtifactUploadResponse,
} from '@shipmap/contracts';
import { ArtifactEntity, ReleaseEntity } from '@shipmap/database';
import { isMutableRelease } from '@shipmap/domain';
import type { DataSource } from 'typeorm';
import { AccessService } from '../access/access.service';
import { auditActor } from '../audit/actor';
import { AuditService } from '../audit/audit.service';
import type { Caller } from '../auth/current.decorator';
import { ApiError } from '../common/api-error';
import { toArtifact } from '../common/mappers';
import type { ApiEnv } from '../config/env';
import { API_CONFIG, CLOCK, DATA_SOURCE, type Clock } from '../providers';
import { ARTIFACT_STORAGE, type ArtifactStorage } from '../storage/artifact-storage';

/**
 * Post-build artifact handoff (ADR 0003/0007): presigned upload to a staging
 * key, then server-side verification into an immutable object, which the
 * worker performs (ADR 0015, `verifyDueArtifacts`).
 */
@Injectable()
export class ArtifactsService {
  private readonly logger = new Logger(ArtifactsService.name);

  constructor(
    @Inject(DATA_SOURCE) private readonly dataSource: DataSource,
    @Inject(API_CONFIG) private readonly config: ApiEnv,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ARTIFACT_STORAGE) private readonly storage: ArtifactStorage,
    private readonly access: AccessService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Declares an artifact (target, size, SHA-256) and returns a short-lived
   * upload URL. Retry-safe: repeating the call for a pending or rejected
   * artifact of the same target re-declares it and issues a fresh URL.
   */
  async prepareUpload(
    caller: Caller,
    releaseId: string,
    input: PrepareArtifactUploadRequest,
  ): Promise<PrepareArtifactUploadResponse> {
    if (input.size > this.config.MAX_ARTIFACT_SIZE_BYTES) {
      throw ApiError.unprocessable(
        'artifact_too_large',
        `Artifacts may be at most ${this.config.MAX_ARTIFACT_SIZE_BYTES} bytes`,
      );
    }
    const now = this.clock.now();
    const artifact = await this.dataSource.transaction(async (manager) => {
      const { release, application } = await this.access.requireRelease(
        caller.principal,
        releaseId,
        'releases.write',
        manager,
        true,
      );
      if (!isMutableRelease(release.status)) {
        throw ApiError.conflict('release_not_draft', 'Artifacts can be added only to drafts');
      }
      const existing = await manager.findOneBy(ArtifactEntity, {
        releaseId: release.id,
        platform: input.platform,
        arch: input.arch,
        packageType: input.packageType,
      });
      if (existing?.status === 'finalized') {
        throw ApiError.conflict(
          'artifact_exists',
          'A finalized artifact already exists for this target; delete it first',
        );
      }
      if (existing?.status === 'verifying') {
        throw ApiError.conflict(
          'artifact_verifying',
          'The artifact for this target is being verified; wait for the result or delete it first',
        );
      }
      let saved: ArtifactEntity;
      if (existing) {
        existing.status = 'pending';
        existing.declaredSize = input.size;
        existing.declaredSha256 = input.sha256;
        existing.failureReason = null;
        saved = await manager.save(existing);
      } else {
        const id = randomUUID();
        saved = await manager.save(
          manager.create(ArtifactEntity, {
            id,
            releaseId: release.id,
            applicationId: application.id,
            platform: input.platform,
            arch: input.arch,
            packageType: input.packageType,
            status: 'pending',
            declaredSize: input.size,
            declaredSha256: input.sha256,
            stagingKey: `staging/${application.id}/${release.id}/${id}`,
            objectKey: null,
            sizeBytes: null,
            sha256: null,
            failureReason: null,
            finalizedAt: null,
            verificationRequestedAt: null,
            verificationToken: null,
            verificationLeaseUntil: null,
          }),
        );
      }
      await this.audit.record(manager, {
        organizationId: application.organizationId,
        applicationId: application.id,
        actor: auditActor(caller.principal),
        action: 'artifact.upload_prepared',
        resourceType: 'artifact',
        resourceId: saved.id,
        requestId: caller.requestId,
        details: {
          releaseId: release.id,
          target: `${input.platform}/${input.arch}/${input.packageType}`,
          declaredSize: input.size,
          declaredSha256: input.sha256,
        },
      });
      return saved;
    });

    const upload = await this.storage.presignUpload(
      artifact.stagingKey,
      artifact.declaredSize,
      this.config.UPLOAD_URL_TTL_SECONDS,
      now,
    );
    return {
      artifact: toArtifact(artifact),
      upload: { ...upload, expiresAt: upload.expiresAt.toISOString() },
    };
  }

  /**
   * Requests verification of the uploaded bytes (ADR 0015). The upload's size
   * is checked here, so a wrong or missing upload fails at once; the artifact
   * then becomes `verifying` and the worker copies the upload to a fresh,
   * never-reused object key, hashes that copy and finalizes or rejects it.
   * Idempotent: a verifying or finalized artifact is returned as it is, and a
   * rejected one can be finalized again after a new upload.
   */
  async finalize(caller: Caller, artifactId: string): Promise<Artifact> {
    const { artifact, application } = await this.access.requireArtifact(
      caller.principal,
      artifactId,
      'releases.write',
    );
    if (artifact.status === 'finalized' || artifact.status === 'verifying') {
      return toArtifact(artifact);
    }
    await this.assertDraft(artifact.releaseId);

    const stagedSize = await this.storage.size(artifact.stagingKey);
    if (stagedSize === null) {
      throw ApiError.conflict('upload_missing', 'No uploaded object was found for this artifact');
    }

    const now = this.clock.now();
    const outcome = await this.dataSource.transaction(async (manager) => {
      const release = await manager
        .getRepository(ReleaseEntity)
        .createQueryBuilder('r')
        .setLock('pessimistic_write')
        .where('r.id = :id', { id: artifact.releaseId })
        .getOneOrFail();
      const current = await manager
        .getRepository(ArtifactEntity)
        .createQueryBuilder('a')
        .setLock('pessimistic_write')
        .where('a.id = :id', { id: artifact.id })
        .getOne();
      if (!current) {
        return { kind: 'gone' } as const;
      }
      if (current.status === 'finalized' || current.status === 'verifying') {
        return { kind: 'already', artifact: current } as const;
      }
      if (!isMutableRelease(release.status)) {
        return { kind: 'not_draft' } as const;
      }
      const target = `${current.platform}/${current.arch}/${current.packageType}`;
      if (stagedSize !== current.declaredSize) {
        current.status = 'rejected';
        current.failureReason = 'size_mismatch';
        await manager.save(current);
        await this.audit.record(manager, {
          organizationId: application.organizationId,
          applicationId: application.id,
          actor: auditActor(caller.principal),
          action: 'artifact.rejected',
          resourceType: 'artifact',
          resourceId: current.id,
          requestId: caller.requestId,
          details: {
            releaseId: current.releaseId,
            target,
            reason: 'size_mismatch',
            declaredSize: current.declaredSize,
            declaredSha256: current.declaredSha256,
            actualSize: stagedSize,
          },
        });
        return { kind: 'size_mismatch', declaredSize: current.declaredSize } as const;
      }
      current.status = 'verifying';
      current.verificationRequestedAt = now;
      current.verificationToken = null;
      current.verificationLeaseUntil = null;
      current.failureReason = null;
      const saved = await manager.save(current);
      await this.audit.record(manager, {
        organizationId: application.organizationId,
        applicationId: application.id,
        actor: auditActor(caller.principal),
        action: 'artifact.verification_requested',
        resourceType: 'artifact',
        resourceId: saved.id,
        requestId: caller.requestId,
        details: {
          releaseId: saved.releaseId,
          target,
          declaredSize: saved.declaredSize,
          declaredSha256: saved.declaredSha256,
        },
      });
      return { kind: 'verifying', artifact: saved } as const;
    });

    switch (outcome.kind) {
      case 'verifying':
      case 'already':
        return toArtifact(outcome.artifact);
      case 'gone':
        throw ApiError.notFound('Artifact');
      case 'not_draft':
        throw ApiError.conflict('release_not_draft', 'The release is no longer a draft');
      case 'size_mismatch':
        throw ApiError.unprocessable(
          'size_mismatch',
          'Uploaded object size does not match the declared size',
          { declaredSize: outcome.declaredSize, actualSize: stagedSize },
        );
    }
  }

  /** Removes an artifact from a draft (e.g. a wrong upload). */
  async remove(caller: Caller, artifactId: string): Promise<void> {
    const keys = await this.dataSource.transaction(async (manager) => {
      const { artifact, application } = await this.access.requireArtifact(
        caller.principal,
        artifactId,
        'releases.write',
        manager,
      );
      const release = await manager
        .getRepository(ReleaseEntity)
        .createQueryBuilder('r')
        .setLock('pessimistic_write')
        .where('r.id = :id', { id: artifact.releaseId })
        .getOneOrFail();
      if (!isMutableRelease(release.status)) {
        throw ApiError.conflict(
          'release_not_draft',
          'Artifacts of published releases are immutable',
        );
      }
      await manager.delete(ArtifactEntity, { id: artifact.id });
      await this.audit.record(manager, {
        organizationId: application.organizationId,
        applicationId: application.id,
        actor: auditActor(caller.principal),
        action: 'artifact.deleted',
        resourceType: 'artifact',
        resourceId: artifact.id,
        requestId: caller.requestId,
        details: {
          releaseId: artifact.releaseId,
          target: `${artifact.platform}/${artifact.arch}/${artifact.packageType}`,
        },
      });
      return [artifact.stagingKey, artifact.objectKey];
    });
    for (const key of keys) {
      if (key) {
        await this.deleteQuietly(key);
      }
    }
  }

  private async assertDraft(releaseId: string): Promise<void> {
    const release = await this.dataSource.manager.findOneByOrFail(ReleaseEntity, { id: releaseId });
    if (!isMutableRelease(release.status)) {
      throw ApiError.conflict('release_not_draft', 'The release is no longer a draft');
    }
  }

  /** Object cleanup is best effort; orphans are left for explicit GC (ADR 0003). */
  private async deleteQuietly(key: string): Promise<void> {
    try {
      await this.storage.delete(key);
    } catch (error) {
      this.logger.warn(
        `Could not delete object ${key}: ${error instanceof Error ? error.name : 'unknown error'}`,
      );
    }
  }
}
