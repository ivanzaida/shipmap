import type {
  ApiKey,
  ApiKeyScopeName,
  Application,
  AuditEntry,
  Channel,
  Member,
  Organization,
  RoleName,
} from '@shipmap/contracts';
import type {
  ApiKeyEntity,
  ApplicationEntity,
  AuditLogEntity,
  ChannelEntity,
  MembershipEntity,
  OrganizationEntity,
  UserEntity,
} from '@shipmap/database';
import { API_KEY_SCOPES, type ApiKeyScope } from '@shipmap/domain';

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
  };
}

export function toApplication(entity: ApplicationEntity): Application {
  return {
    id: entity.id,
    organizationId: entity.organizationId,
    slug: entity.slug,
    name: entity.name,
    registrationEnabled: entity.registrationEnabled,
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
    action: entity.action,
    resourceType: entity.resourceType,
    resourceId: entity.resourceId,
    requestId: entity.requestId,
    details: entity.details,
    createdAt: entity.createdAt.toISOString(),
  };
}
