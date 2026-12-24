import { Inject, Injectable } from '@nestjs/common';
import {
  ArchSchema,
  PackageTypeSchema,
  PlatformSchema,
  type CreateReleaseRequest,
  type NotesChangedDetails,
  type Page,
  type PageQuery,
  type PublishReleaseRequest,
  type Release,
  type RevokeReleaseRequest,
  type UpdateReleaseRequest,
} from '@shipmap/contracts';
import {
  ArtifactEntity,
  ChannelEntity,
  ChannelReleaseEntity,
  ReleaseEntity,
  RolloutDecisionEntity,
  RolloutEntity,
  SigningKeyEntity,
  recordHeadRefreshNeeded,
  recordReleaseEvent,
  recordRolloutEvent,
  type EventActor,
} from '@shipmap/database';
import {
  checkManifestAgainstRelease,
  checkPublish,
  checkRevoke,
  decodePublicKey,
  decodeSignature,
  isMutableRelease,
  parseManifestV1,
  parseVersion,
  sha256Hex,
  verifyManifestSignature,
  type ManifestArtifact,
} from '@shipmap/domain';
import { In, type DataSource, type EntityManager } from 'typeorm';
import { AccessService } from '../access/access.service';
import { auditActor } from '../audit/actor';
import { AuditService } from '../audit/audit.service';
import type { Caller } from '../auth/current.decorator';
import { ApiError } from '../common/api-error';
import { uniqueViolation } from '../common/db-errors';
import { notesSha256, toRelease } from '../common/mappers';
import { decodeCursor, toPage } from '../common/pagination';
import { CLOCK, DATA_SOURCE, type Clock } from '../providers';

/**
 * Release drafts, publishing and global revocation (HANDOVER §7, ADR 0009).
 * Publishing verifies a publisher-signed manifest; Shipmap never signs.
 */
/** Who caused a release event, for alerts (never part of webhook payloads). */
function eventActor(caller: Caller): EventActor {
  return caller.principal.kind === 'user'
    ? { type: 'user', id: caller.principal.userId }
    : { type: 'api_key', id: caller.principal.apiKeyId };
}

@Injectable()
export class ReleasesService {
  constructor(
    @Inject(DATA_SOURCE) private readonly dataSource: DataSource,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly access: AccessService,
    private readonly audit: AuditService,
  ) {}

  /** Newest first. */
  async list(caller: Caller, applicationId: string, query: PageQuery): Promise<Page<Release>> {
    await this.access.requireApplication(caller.principal, applicationId, 'releases.read');
    const cursor = decodeCursor(query.cursor);
    const builder = this.dataSource
      .getRepository(ReleaseEntity)
      .createQueryBuilder('r')
      .where('r.application_id = :applicationId', { applicationId })
      .orderBy('r.created_at', 'DESC')
      .addOrderBy('r.id', 'DESC')
      .limit(query.limit + 1);
    if (cursor) {
      builder.andWhere('(r.created_at, r.id) < (:t, :i)', { t: cursor.createdAt, i: cursor.id });
    }
    const releases = await builder.getMany();
    const views = await this.views(this.dataSource.manager, releases);
    return toPage(releases, query.limit, (release) => this.mustView(views, release.id));
  }

  async create(
    caller: Caller,
    applicationId: string,
    input: CreateReleaseRequest,
  ): Promise<Release> {
    const version = parseVersion(input.version);
    if (!version) {
      throw ApiError.validation([
        { path: 'version', message: 'must be a strict SemVer 2.0.0 version without a "v" prefix' },
      ]);
    }
    try {
      return await this.dataSource.transaction(async (manager) => {
        const { application } = await this.access.requireApplication(
          caller.principal,
          applicationId,
          'releases.write',
          manager,
        );
        const actor = auditActor(caller.principal);
        const creator =
          caller.principal.kind === 'user'
            ? { type: 'user' as const, id: caller.principal.userId }
            : { type: 'api_key' as const, id: caller.principal.apiKeyId };
        const release = await manager.save(
          manager.create(ReleaseEntity, {
            applicationId: application.id,
            version: version.text,
            versionPrecedence: version.precedenceKey,
            status: 'draft',
            notes: input.notes,
            manifest: null,
            manifestDigest: null,
            signature: null,
            signingKeyId: null,
            createdByType: creator.type,
            createdById: creator.id,
            publishedAt: null,
            revokedAt: null,
            revokeReason: null,
          }),
        );
        await this.audit.record(manager, {
          organizationId: application.organizationId,
          applicationId: application.id,
          actor,
          action: 'release.created',
          resourceType: 'release',
          resourceId: release.id,
          requestId: caller.requestId,
          details: { applicationId: application.id, version: release.version },
        });
        return toRelease(release, [], null);
      });
    } catch (error) {
      if (uniqueViolation(error) === 'UQ_releases_application_precedence') {
        throw ApiError.conflict(
          'version_exists',
          'A release with the same SemVer precedence already exists for this application',
        );
      }
      throw error;
    }
  }

  async get(caller: Caller, releaseId: string): Promise<Release> {
    const { release } = await this.access.requireRelease(
      caller.principal,
      releaseId,
      'releases.read',
    );
    const views = await this.views(this.dataSource.manager, [release]);
    return this.mustView(views, release.id);
  }

  async updateNotes(
    caller: Caller,
    releaseId: string,
    input: UpdateReleaseRequest,
  ): Promise<Release> {
    return this.dataSource.transaction(async (manager) => {
      const { release, application } = await this.access.requireRelease(
        caller.principal,
        releaseId,
        'releases.write',
        manager,
        true,
      );
      if (!isMutableRelease(release.status)) {
        throw ApiError.conflict('release_not_draft', 'Only draft releases can be edited');
      }
      const saved = notesSha256(release.notes);
      if (
        input.expectedNotesSha256 !== undefined &&
        input.expectedNotesSha256 !== saved &&
        // Sent again after its answer got lost, an edit is not a conflict.
        input.notes !== release.notes
      ) {
        const details: NotesChangedDetails = { notes: release.notes, notesSha256: saved };
        throw ApiError.conflict('notes_changed', 'The notes were changed meanwhile', details);
      }
      release.notes = input.notes;
      await manager.save(release);
      await this.audit.record(manager, {
        organizationId: application.organizationId,
        applicationId: application.id,
        actor: auditActor(caller.principal),
        action: 'release.notes_updated',
        resourceType: 'release',
        resourceId: release.id,
        requestId: caller.requestId,
        details: { applicationId: application.id },
      });
      const views = await this.views(manager, [release]);
      return this.mustView(views, release.id);
    });
  }

  async publish(caller: Caller, releaseId: string, input: PublishReleaseRequest): Promise<Release> {
    const manifestBytes = Buffer.from(input.manifest, 'base64url');
    const signature = decodeSignature(input.signature);
    if (manifestBytes.toString('base64url') !== input.manifest || !signature) {
      throw ApiError.validation([{ path: 'manifest', message: 'must be unpadded base64url' }]);
    }
    const now = this.clock.now();

    return this.dataSource.transaction(async (manager) => {
      const { release, application } = await this.access.requireRelease(
        caller.principal,
        releaseId,
        'releases.publish',
        manager,
        true,
      );
      if (checkPublish(release.status)) {
        throw ApiError.conflict('release_not_draft', 'Only draft releases can be published');
      }

      const key = await manager.findOneBy(SigningKeyEntity, {
        applicationId: application.id,
        keyId: input.keyId,
      });
      if (!key) {
        throw ApiError.unprocessable(
          'unknown_signing_key',
          'No signing key with this id is registered for the application',
        );
      }
      if (key.status !== 'active') {
        throw ApiError.unprocessable('signing_key_revoked', 'The signing key has been revoked');
      }
      if (key.purpose !== 'release') {
        // Freshness keys sign channel heads only (ADR 0021).
        throw ApiError.unprocessable(
          'wrong_key_purpose',
          'This key is registered for channel heads, not for release manifests',
        );
      }
      const publicKey = decodePublicKey(key.publicKey);
      if (!publicKey || !verifyManifestSignature(publicKey, manifestBytes, signature)) {
        throw ApiError.unprocessable(
          'signature_invalid',
          'The signature does not verify over the manifest bytes',
        );
      }

      const parsed = parseManifestV1(manifestBytes);
      if (!parsed.ok) {
        throw ApiError.unprocessable(
          parsed.error,
          parsed.error === 'non_canonical_manifest'
            ? 'Manifest bytes are not in canonical form (ADR 0009)'
            : 'Manifest does not match the v1 schema (ADR 0009)',
        );
      }

      const artifacts = await manager.find(ArtifactEntity, { where: { releaseId: release.id } });
      if (artifacts.length === 0) {
        throw ApiError.conflict('no_artifacts', 'A release needs at least one finalized artifact');
      }
      // The database refuses the publish too (ADR 0015); these give the reason.
      if (artifacts.some((artifact) => artifact.status === 'verifying')) {
        throw ApiError.conflict(
          'artifacts_verifying',
          'Artifacts are still being verified; publish when every artifact is finalized',
        );
      }
      if (artifacts.some((artifact) => artifact.status !== 'finalized')) {
        throw ApiError.conflict(
          'artifacts_pending',
          'Finalize or delete every pending or rejected artifact before publishing',
        );
      }
      const problems = checkManifestAgainstRelease(
        parsed.manifest,
        {
          applicationId: application.id,
          releaseId: release.id,
          version: release.version,
          artifacts: artifacts.map(toManifestArtifact),
        },
        now,
      );
      if (problems.length > 0) {
        throw ApiError.unprocessable(
          'manifest_mismatch',
          'The signed manifest does not describe this release',
          { problems },
        );
      }

      release.status = 'published';
      release.manifest = manifestBytes;
      release.manifestDigest = sha256Hex(manifestBytes);
      release.signature = input.signature;
      release.signingKeyId = key.id;
      release.publishedAt = now;
      await manager.save(release);
      await recordReleaseEvent(manager, 'release.published', release, now, eventActor(caller));
      await this.audit.record(manager, {
        organizationId: application.organizationId,
        applicationId: application.id,
        actor: auditActor(caller.principal),
        action: 'release.published',
        resourceType: 'release',
        resourceId: release.id,
        requestId: caller.requestId,
        details: {
          applicationId: application.id,
          version: release.version,
          manifestDigest: release.manifestDigest,
          keyId: key.keyId,
          artifactCount: artifacts.length,
        },
      });
      return toRelease(release, artifacts, key);
    });
  }

  /**
   * Global revocation: the release leaves every future eligibility decision.
   * It cannot uninstall updates or recall URLs already issued (HANDOVER §7).
   */
  async revoke(caller: Caller, releaseId: string, input: RevokeReleaseRequest): Promise<Release> {
    const now = this.clock.now();
    return this.dataSource.transaction(async (manager) => {
      const { release, application } = await this.access.requireRelease(
        caller.principal,
        releaseId,
        'releases.publish',
        manager,
        true,
      );
      if (checkRevoke(release.status)) {
        throw ApiError.conflict(
          'release_not_published',
          release.status === 'revoked'
            ? 'The release is already revoked'
            : 'Only published releases can be revoked',
        );
      }
      release.status = 'revoked';
      release.revokedAt = now;
      release.revokeReason = input.reason;
      await manager.save(release);
      // Stop every rollout of the release; channel baselines fall back to the
      // previous approved release automatically (DistributionService).
      // Stop every rollout of the release (lock order: release, then rollouts,
      // as in the scheduler). Channel baselines fall back automatically.
      const toStop = await manager.find(RolloutEntity, {
        where: { releaseId: release.id, status: In(['scheduled', 'running', 'paused']) },
        lock: { mode: 'pessimistic_write' },
      });
      for (const rollout of toStop) {
        rollout.status = 'revoked';
        rollout.pausedAt = null;
        rollout.endedAt = now;
        rollout.endReason = 'release revoked';
        rollout.nextEvaluationAt = null;
        rollout.lastDecision = 'revoked';
        rollout.lastDecisionAt = now;
        await manager.save(rollout);
        const decision = manager.create(RolloutDecisionEntity, {
          rolloutId: rollout.id,
          applicationId: rollout.applicationId,
          decidedAt: now,
          actorType: caller.principal.kind === 'user' ? 'user' : 'api_key',
          actorId:
            caller.principal.kind === 'user' ? caller.principal.userId : caller.principal.apiKeyId,
          decision: 'revoked',
          reason: input.reason,
          fromStage: rollout.currentStage,
          toStage: rollout.currentStage,
          fromBps: rollout.percentageBps,
          toBps: rollout.percentageBps,
          policyVersion: rollout.policyVersion,
        });
        decision.details = {};
        await manager.save(decision);
        await recordRolloutEvent(manager, rollout, decision);
      }
      await recordReleaseEvent(manager, 'release.revoked', release, now, eventActor(caller), {
        reason: input.reason,
      });
      // Signed heads of the release's channels must drop it (ADR 0021).
      const entries = await manager.findBy(ChannelReleaseEntity, { releaseId: release.id });
      for (const entry of entries.filter((candidate) => candidate.withdrawnAt === null)) {
        const channel = await manager.findOneByOrFail(ChannelEntity, { id: entry.channelId });
        await recordHeadRefreshNeeded(
          manager,
          channel,
          'revoked',
          release,
          now,
          eventActor(caller),
        );
      }
      await this.audit.record(manager, {
        organizationId: application.organizationId,
        applicationId: application.id,
        actor: auditActor(caller.principal),
        action: 'release.revoked',
        resourceType: 'release',
        resourceId: release.id,
        requestId: caller.requestId,
        details: {
          applicationId: application.id,
          version: release.version,
          reason: input.reason,
          revokedRollouts: toStop.length,
        },
      });
      const views = await this.views(manager, [release]);
      return this.mustView(views, release.id);
    });
  }

  private async views(
    manager: EntityManager,
    releases: ReleaseEntity[],
  ): Promise<Map<string, Release>> {
    if (releases.length === 0) {
      return new Map();
    }
    const ids = releases.map((release) => release.id);
    const artifacts = await manager
      .getRepository(ArtifactEntity)
      .createQueryBuilder('a')
      .where('a.release_id IN (:...ids)', { ids })
      .orderBy('a.platform', 'ASC')
      .addOrderBy('a.arch', 'ASC')
      .addOrderBy('a.package_type', 'ASC')
      .getMany();
    const keyIds = [
      ...new Set(releases.map((release) => release.signingKeyId).filter((id) => id !== null)),
    ];
    const keys =
      keyIds.length > 0
        ? await manager
            .getRepository(SigningKeyEntity)
            .createQueryBuilder('k')
            .where('k.id IN (:...keyIds)', { keyIds })
            .getMany()
        : [];
    const keyById = new Map(keys.map((key) => [key.id, key]));
    return new Map(
      releases.map((release) => [
        release.id,
        toRelease(
          release,
          artifacts.filter((artifact) => artifact.releaseId === release.id),
          release.signingKeyId ? (keyById.get(release.signingKeyId) ?? null) : null,
        ),
      ]),
    );
  }

  private mustView(views: Map<string, Release>, id: string): Release {
    const view = views.get(id);
    if (!view) {
      throw new Error(`Release view ${id} missing`);
    }
    return view;
  }
}

function toManifestArtifact(artifact: ArtifactEntity): ManifestArtifact {
  if (artifact.sizeBytes === null || artifact.sha256 === null) {
    throw new Error(`Artifact ${artifact.id} is not finalized`);
  }
  return {
    platform: PlatformSchema.parse(artifact.platform),
    arch: ArchSchema.parse(artifact.arch),
    packageType: PackageTypeSchema.parse(artifact.packageType),
    size: artifact.sizeBytes,
    sha256: artifact.sha256,
  };
}
