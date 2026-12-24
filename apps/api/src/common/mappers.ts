import {
  ArchSchema,
  PackageTypeSchema,
  PlatformSchema,
  type ApiKey,
  type ApiKeyScopeName,
  type Artifact,
  type ChannelRelease,
  type EnrollmentToken,
  type Installation,
  type Rollout,
  type RolloutDecision,
  type Release,
  type SigningKey,
  type Application,
  type AuditEntry,
  type Channel,
  type Member,
  type Organization,
  type RoleName,
} from '@shipmap/contracts';
import type {
  ApiKeyEntity,
  ApplicationEntity,
  ArtifactEntity,
  ChannelReleaseEntity,
  EnrollmentTokenEntity,
  InstallationEntity,
  RolloutDecisionEntity,
  RolloutEntity,
  ReleaseEntity,
  SigningKeyEntity,
  AuditLogEntity,
  ChannelEntity,
  MembershipEntity,
  OrganizationEntity,
  UserEntity,
} from '@shipmap/database';
import {
  API_KEY_SCOPES,
  enrollmentTokenStatus,
  isOfferable,
  parsePolicy,
  sha256Hex,
  type ApiKeyScope,
} from '@shipmap/domain';

export function toOrganization(entity: OrganizationEntity, role: RoleName): Organization {
  return {
    id: entity.id,
    slug: entity.slug,
    name: entity.name,
    role,
    createdAt: entity.createdAt.toISOString(),
  };
}

export function toMember(membership: MembershipEntity, user: UserEntity): Member {
  return {
    userId: user.id,
    email: user.emailNormalized,
    displayName: user.displayName,
    status: user.status,
    role: membership.role,
    createdAt: membership.createdAt.toISOString(),
    activationExpiresAt:
      user.status === 'pending' && user.activationExpiresAt
        ? user.activationExpiresAt.toISOString()
        : null,
  };
}

export function toApplication(entity: ApplicationEntity): Application {
  return {
    id: entity.id,
    organizationId: entity.organizationId,
    slug: entity.slug,
    name: entity.name,
    registrationEnabled: entity.registrationEnabled,
    updateReportingEnabled: entity.updateReportingEnabled,
    freshnessMode: entity.freshnessMode,
    defaultChannelId: entity.defaultChannelId,
    createdAt: entity.createdAt.toISOString(),
  };
}

export function toChannel(entity: ChannelEntity): Channel {
  return {
    id: entity.id,
    applicationId: entity.applicationId,
    slug: entity.slug,
    name: entity.name,
    visibility: entity.visibility,
    createdAt: entity.createdAt.toISOString(),
  };
}

export function apiKeyScopes(scopes: readonly string[]): ApiKeyScope[] {
  return API_KEY_SCOPES.filter((scope) => scopes.includes(scope));
}

export function toApiKey(entity: ApiKeyEntity): ApiKey {
  const scopes: ApiKeyScopeName[] = apiKeyScopes(entity.scopes);
  return {
    id: entity.id,
    applicationId: entity.applicationId,
    name: entity.name,
    scopes,
    expiresAt: entity.expiresAt.toISOString(),
    createdAt: entity.createdAt.toISOString(),
    lastUsedAt: entity.lastUsedAt?.toISOString() ?? null,
    revokedAt: entity.revokedAt?.toISOString() ?? null,
  };
}

export function toAuditEntry(entity: AuditLogEntity): AuditEntry {
  return {
    id: entity.id,
    actorType: entity.actorType,
    actorId: entity.actorId,
    applicationId: entity.applicationId,
    action: entity.action,
    resourceType: entity.resourceType,
    resourceId: entity.resourceId,
    requestId: entity.requestId,
    details: entity.details,
    createdAt: entity.createdAt.toISOString(),
  };
}

export function toSigningKey(entity: SigningKeyEntity): SigningKey {
  return {
    id: entity.id,
    applicationId: entity.applicationId,
    keyId: entity.keyId,
    name: entity.name,
    publicKey: entity.publicKey,
    status: entity.status,
    purpose: entity.purpose,
    createdAt: entity.createdAt.toISOString(),
    revokedAt: entity.revokedAt?.toISOString() ?? null,
  };
}

export function toArtifact(entity: ArtifactEntity): Artifact {
  return {
    id: entity.id,
    releaseId: entity.releaseId,
    // Values are constrained by CHECK constraints; parse rather than cast.
    platform: PlatformSchema.parse(entity.platform),
    arch: ArchSchema.parse(entity.arch),
    packageType: PackageTypeSchema.parse(entity.packageType),
    status: entity.status,
    declaredSize: entity.declaredSize,
    declaredSha256: entity.declaredSha256,
    size: entity.sizeBytes,
    sha256: entity.sha256,
    failureReason: entity.failureReason,
    createdAt: entity.createdAt.toISOString(),
    finalizedAt: entity.finalizedAt?.toISOString() ?? null,
    verificationRequestedAt: entity.verificationRequestedAt?.toISOString() ?? null,
  };
}

/** What a client sends back to say which notes its edit started from. */
export const notesSha256 = (notes: string): string => sha256Hex(Buffer.from(notes, 'utf8'));

export function toRelease(
  entity: ReleaseEntity,
  artifacts: ArtifactEntity[],
  signingKey: SigningKeyEntity | null,
): Release {
  const signedManifest =
    entity.manifest && entity.signature && entity.manifestDigest && signingKey
      ? {
          manifest: entity.manifest.toString('base64url'),
          signature: entity.signature,
          keyId: signingKey.keyId,
          manifestDigest: entity.manifestDigest,
        }
      : null;
  return {
    id: entity.id,
    applicationId: entity.applicationId,
    version: entity.version,
    status: entity.status,
    notes: entity.notes,
    notesSha256: notesSha256(entity.notes),
    createdAt: entity.createdAt.toISOString(),
    publishedAt: entity.publishedAt?.toISOString() ?? null,
    revokedAt: entity.revokedAt?.toISOString() ?? null,
    revokeReason: entity.revokeReason,
    signedManifest,
    artifacts: artifacts.map(toArtifact),
  };
}

export function toChannelRelease(
  entity: ChannelReleaseEntity,
  release: ReleaseEntity,
): ChannelRelease {
  return {
    channelId: entity.channelId,
    releaseId: entity.releaseId,
    version: release.version,
    releaseStatus: release.status,
    promotedAt: entity.promotedAt.toISOString(),
    withdrawnAt: entity.withdrawnAt?.toISOString() ?? null,
    offerable: isOfferable(release.status, entity.withdrawnAt),
  };
}

export function toRollout(entity: RolloutEntity, version: string): Rollout {
  const policy = entity.policy === null ? null : parsePolicy(entity.policy);
  return {
    id: entity.id,
    applicationId: entity.applicationId,
    channelId: entity.channelId,
    releaseId: entity.releaseId,
    version,
    baselineReleaseId: entity.baselineReleaseId,
    status: entity.status,
    percentageBps: entity.percentageBps,
    createdAt: entity.createdAt.toISOString(),
    pausedAt: entity.pausedAt?.toISOString() ?? null,
    completedAt: entity.completedAt?.toISOString() ?? null,
    endedAt: entity.endedAt?.toISOString() ?? null,
    endReason: entity.endReason,
    policy,
    policyVersion: entity.policyVersion,
    currentStage: entity.currentStage,
    stageEnteredAt: entity.stageEnteredAt?.toISOString() ?? null,
    nextEvaluationAt: entity.nextEvaluationAt?.toISOString() ?? null,
    startsAt: entity.startsAt?.toISOString() ?? null,
    lastDecision: entity.lastDecision,
    lastDecisionAt: entity.lastDecisionAt?.toISOString() ?? null,
  };
}

export function toRolloutDecision(entity: RolloutDecisionEntity): RolloutDecision {
  return {
    id: entity.id,
    rolloutId: entity.rolloutId,
    decidedAt: entity.decidedAt.toISOString(),
    actorType: entity.actorType,
    actorId: entity.actorId,
    decision: entity.decision,
    reason: entity.reason,
    fromStage: entity.fromStage,
    toStage: entity.toStage,
    fromBps: entity.fromBps,
    toBps: entity.toBps,
    policyVersion: entity.policyVersion,
    details: entity.details,
  };
}

export function toInstallation(entity: InstallationEntity): Installation {
  return {
    id: entity.id,
    channelId: entity.channelId,
    platform: PlatformSchema.parse(entity.platform),
    arch: ArchSchema.parse(entity.arch),
    packageType: PackageTypeSchema.parse(entity.packageType),
    currentVersion: entity.currentVersion,
    sdkVersion: entity.sdkVersion,
    enrollmentTokenId: entity.enrollmentTokenId,
    createdAt: entity.createdAt.toISOString(),
    lastSeenAt: entity.lastSeenAt.toISOString(),
  };
}

/** Never includes the secret or its hash. */
export function toEnrollmentToken(entity: EnrollmentTokenEntity, now: Date): EnrollmentToken {
  return {
    id: entity.id,
    applicationId: entity.applicationId,
    channelId: entity.channelId,
    name: entity.name,
    status: enrollmentTokenStatus(entity, now),
    expiresAt: entity.expiresAt?.toISOString() ?? null,
    maxUses: entity.maxUses,
    useCount: entity.useCount,
    createdByUserId: entity.createdByUserId,
    createdAt: entity.createdAt.toISOString(),
    lastUsedAt: entity.lastUsedAt?.toISOString() ?? null,
    revokedAt: entity.revokedAt?.toISOString() ?? null,
  };
}
