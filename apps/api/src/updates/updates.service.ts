import { Inject, Injectable } from '@nestjs/common';
import {
  ArchSchema,
  PackageTypeSchema,
  PlatformSchema,
  type AuthorizeUpdateRequest,
  type AuthorizeUpdateResponse,
  type UpdateCheckRequest,
  type UpdateCheckResponse,
  type UpdateOffer,
} from '@shipmap/contracts';
import {
  ArtifactEntity,
  InstallationEntity,
  ReleaseEntity,
  SigningKeyEntity,
} from '@shipmap/database';
import {
  parseVersion,
  selectUpdate,
  type ArtifactTarget,
  type SelectionResult,
} from '@shipmap/domain';
import type { DataSource, EntityManager } from 'typeorm';
import type { ClientCaller } from '../auth/current.decorator';
import { ApiError } from '../common/api-error';
import type { ApiEnv } from '../config/env';
import { DistributionService } from '../distribution/distribution.service';
import { API_CONFIG, CLOCK, DATA_SOURCE, type Clock } from '../providers';
import { ARTIFACT_STORAGE, type ArtifactStorage } from '../storage/artifact-storage';

interface OfferContent {
  release: ReleaseEntity;
  artifact: ArtifactEntity;
  key: SigningKeyEntity;
}

interface Decision {
  result: SelectionResult;
  /** Loaded in the same snapshot as the decision when it is an offer. */
  content: OfferContent | null;
}

/**
 * Client update protocol (HANDOVER §8 "Update selection"). The installation,
 * its application, channel and target come from the credential and the
 * registration, never from the request body. Selection reads one consistent
 * snapshot; download URLs are issued only after it.
 */
@Injectable()
export class UpdatesService {
  constructor(
    @Inject(DATA_SOURCE) private readonly dataSource: DataSource,
    @Inject(API_CONFIG) private readonly config: ApiEnv,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ARTIFACT_STORAGE) private readonly storage: ArtifactStorage,
    private readonly distribution: DistributionService,
  ) {}

  async check(caller: ClientCaller, input: UpdateCheckRequest): Promise<UpdateCheckResponse> {
    if (!parseVersion(input.currentVersion)) {
      throw ApiError.validation([{ path: 'currentVersion', message: 'must be strict SemVer' }]);
    }
    const installation = await this.recordCheckIn(caller, input);
    const { result, content } = await this.decide(installation);
    if (result.kind !== 'offer' || !content) {
      return { status: result.kind === 'offer' ? 'up_to_date' : result.kind };
    }
    return this.offer(installation, content, result.rolloutId, result.currentReleaseRevoked);
  }

  /**
   * Rechecks, immediately before install, that the release is still what this
   * installation would be offered, and issues a fresh download URL if so.
   */
  async authorize(
    caller: ClientCaller,
    input: AuthorizeUpdateRequest,
  ): Promise<AuthorizeUpdateResponse> {
    const installation = await this.dataSource.manager.findOneBy(InstallationEntity, {
      id: caller.principal.installationId,
    });
    if (!installation) {
      throw ApiError.unauthorized('invalid_installation_credential', 'Installation not found');
    }
    const { result, content } = await this.decide(installation);
    if (result.kind !== 'offer' || !content) {
      return { authorized: false, reason: result.kind === 'offer' ? 'up_to_date' : result.kind };
    }
    if (result.releaseId !== input.releaseId) {
      return { authorized: false, reason: 'superseded' };
    }
    const offer = await this.offer(installation, content, result.rolloutId, false);
    return {
      authorized: true,
      releaseId: offer.releaseId,
      downloadUrl: offer.downloadUrl,
      downloadUrlExpiresAt: offer.downloadUrlExpiresAt,
    };
  }

  private target(installation: InstallationEntity): ArtifactTarget {
    return {
      platform: PlatformSchema.parse(installation.platform),
      arch: ArchSchema.parse(installation.arch),
      packageType: PackageTypeSchema.parse(installation.packageType),
    };
  }

  /** Validates the declared target and records version and last-seen, throttled. */
  private async recordCheckIn(
    caller: ClientCaller,
    input: UpdateCheckRequest,
  ): Promise<InstallationEntity> {
    const installation = await this.dataSource.manager.findOneBy(InstallationEntity, {
      id: caller.principal.installationId,
    });
    if (!installation) {
      throw ApiError.unauthorized('invalid_installation_credential', 'Installation not found');
    }
    const mismatched = (['platform', 'arch', 'packageType'] as const).filter(
      (field) => input[field] !== undefined && input[field] !== installation[field],
    );
    if (mismatched.length > 0) {
      throw ApiError.validation(
        mismatched.map((field) => ({
          path: field,
          message: 'does not match the registered target',
        })),
      );
    }

    const now = this.clock.now();
    const stale =
      now.getTime() - installation.lastSeenAt.getTime() >=
      this.config.LAST_SEEN_WRITE_INTERVAL_SECONDS * 1000;
    const changed =
      installation.currentVersion !== input.currentVersion ||
      (input.sdkVersion !== undefined && installation.sdkVersion !== input.sdkVersion);
    if (stale || changed) {
      installation.currentVersion = input.currentVersion;
      installation.sdkVersion = input.sdkVersion ?? installation.sdkVersion;
      installation.lastSeenAt = now;
      await this.dataSource.manager.update(
        InstallationEntity,
        { id: installation.id },
        {
          currentVersion: installation.currentVersion,
          sdkVersion: installation.sdkVersion,
          lastSeenAt: now,
        },
      );
    }
    return installation;
  }

  private async decide(installation: InstallationEntity): Promise<Decision> {
    return this.dataSource.transaction('REPEATABLE READ', async (manager) => {
      const snapshot = await this.distribution.snapshot(manager, installation.channelId);
      const releaseIds = [snapshot.baseline?.id, snapshot.rolloutRelease?.id].filter(
        (id): id is string => id !== undefined,
      );
      const targets = await this.distribution.targets(manager, releaseIds);
      const result = selectUpdate({
        installationId: installation.id,
        currentVersion: installation.currentVersion,
        target: this.target(installation),
        baseline: snapshot.baseline
          ? this.distribution.selectable(snapshot.baseline, false, targets)
          : null,
        rollout:
          snapshot.rollout && snapshot.rolloutRelease
            ? {
                rolloutId: snapshot.rollout.id,
                status: snapshot.rollout.status,
                percentageBps: snapshot.rollout.percentageBps,
                cohortSalt: snapshot.rollout.cohortSalt,
                release: this.distribution.selectable(
                  snapshot.rolloutRelease,
                  snapshot.rolloutWithdrawn,
                  targets,
                ),
              }
            : null,
        currentReleaseRevoked: await this.currentReleaseRevoked(manager, installation),
      });
      if (result.kind !== 'offer') {
        return { result, content: null };
      }
      return { result, content: await this.offerContent(manager, installation, result.releaseId) };
    });
  }

  /** Null if the chosen release lacks signed content or a finalized artifact. */
  private async offerContent(
    manager: EntityManager,
    installation: InstallationEntity,
    releaseId: string,
  ): Promise<OfferContent | null> {
    const release = await manager.findOneByOrFail(ReleaseEntity, { id: releaseId });
    const target = this.target(installation);
    const artifact = await manager.findOneBy(ArtifactEntity, {
      releaseId,
      platform: target.platform,
      arch: target.arch,
      packageType: target.packageType,
      status: 'finalized',
    });
    if (release.status !== 'published' || !release.signingKeyId || !artifact) {
      return null;
    }
    const key = await manager.findOneByOrFail(SigningKeyEntity, { id: release.signingKeyId });
    return { release, artifact, key };
  }

  private async currentReleaseRevoked(
    manager: EntityManager,
    installation: InstallationEntity,
  ): Promise<boolean> {
    const version = parseVersion(installation.currentVersion);
    if (!version) {
      return false;
    }
    const current = await manager.findOneBy(ReleaseEntity, {
      applicationId: installation.applicationId,
      versionPrecedence: version.precedenceKey,
    });
    return current?.status === 'revoked';
  }

  private async offer(
    installation: InstallationEntity,
    content: OfferContent,
    rolloutId: string | null,
    currentReleaseRevoked: boolean,
  ): Promise<UpdateOffer> {
    const { release, artifact, key } = content;
    if (
      !release.manifest ||
      !release.signature ||
      !artifact.objectKey ||
      artifact.sizeBytes === null ||
      artifact.sha256 === null
    ) {
      throw new Error(`Release ${release.id} is missing signed content or artifact data`);
    }
    // A revocation committed after the snapshot can still race this URL; the
    // client rechecks with /authorize before installing (HANDOVER §7).
    const download = await this.storage.presignDownload(
      artifact.objectKey,
      this.config.DOWNLOAD_URL_TTL_SECONDS,
      this.clock.now(),
    );
    return {
      status: 'update_available',
      releaseId: release.id,
      rolloutId,
      version: release.version,
      manifest: release.manifest.toString('base64url'),
      signature: release.signature,
      keyId: key.keyId,
      artifact: { ...this.target(installation), size: artifact.sizeBytes, sha256: artifact.sha256 },
      downloadUrl: download.url,
      downloadUrlExpiresAt: download.expiresAt.toISOString(),
      currentReleaseRevoked,
    };
  }
}
