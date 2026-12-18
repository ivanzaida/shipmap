import { Inject, Injectable } from '@nestjs/common';
import {
  ApiKeyEntity,
  ApplicationEntity,
  ArtifactEntity,
  ChannelEntity,
  EnrollmentTokenEntity,
  MembershipEntity,
  OrganizationEntity,
  ReleaseEntity,
  SigningKeyEntity,
  UserEntity,
} from '@shipmap/database';
import {
  API_KEY_SCOPES,
  hasPermission,
  isRole,
  type ApiKeyScope,
  type Permission,
  type Role,
} from '@shipmap/domain';
import type { DataSource, EntityManager } from 'typeorm';
import type { AdminPrincipal, UserPrincipal } from '../auth/principal';
import { ApiError } from '../common/api-error';
import { DATA_SOURCE } from '../providers';

export interface OrganizationAccess {
  organization: OrganizationEntity;
  role: Role;
}

export interface ApplicationAccess {
  organization: OrganizationEntity;
  application: ApplicationEntity;
  /** The member's role, or null for an API key principal. */
  role: Role | null;
}

function isApiKeyScope(permission: Permission): permission is ApiKeyScope {
  return (API_KEY_SCOPES as readonly string[]).includes(permission);
}

/**
 * Resolves the tenant that actually owns a resource and checks the caller's
 * right to it. Client-supplied organization IDs are never trusted alone.
 *
 * Users: a resource that does not exist and a resource in an organization the
 * caller does not belong to both produce the same 404; members without the
 * permission receive 403.
 *
 * API keys: a key sees only its own application. Anything else is 404, and a
 * permission outside the key's scopes is 403.
 */
@Injectable()
export class AccessService {
  constructor(@Inject(DATA_SOURCE) private readonly dataSource: DataSource) {}

  /**
   * Instance-level administration (ADR 0018): only an active account with the
   * instance administrator flag passes; organization roles do not count.
   * Pass the transaction's manager to re-check under the caller's locks.
   */
  async requireInstanceAdmin(
    principal: UserPrincipal,
    manager: EntityManager = this.dataSource.manager,
  ): Promise<UserEntity> {
    const user = await manager.findOneBy(UserEntity, { id: principal.userId });
    if (!user || user.status !== 'active' || !user.isInstanceAdmin) {
      throw ApiError.forbidden(
        'instance_admin_required',
        'This route requires an instance administrator',
      );
    }
    return user;
  }

  async requireOrganization(
    principal: UserPrincipal,
    organizationId: string,
    permission: Permission,
    manager: EntityManager = this.dataSource.manager,
  ): Promise<OrganizationAccess> {
    const organization = await manager.findOneBy(OrganizationEntity, { id: organizationId });
    if (!organization) {
      throw ApiError.notFound('Organization');
    }
    const role = await this.roleIn(manager, principal, organization.id);
    if (!role) {
      throw ApiError.notFound('Organization');
    }
    this.assertRolePermission(role, permission);
    return { organization, role };
  }

  async requireApplication(
    principal: AdminPrincipal,
    applicationId: string,
    permission: Permission,
    manager: EntityManager = this.dataSource.manager,
    resource = 'Application',
  ): Promise<ApplicationAccess> {
    const application = await manager.findOneBy(ApplicationEntity, { id: applicationId });
    if (!application) {
      throw ApiError.notFound(resource);
    }
    const organization = await manager.findOneByOrFail(OrganizationEntity, {
      id: application.organizationId,
    });

    if (principal.kind === 'api_key') {
      if (principal.applicationId !== application.id) {
        throw ApiError.notFound(resource);
      }
      if (!isApiKeyScope(permission) || !principal.scopes.includes(permission)) {
        throw ApiError.forbidden('insufficient_scope', 'API key lacks the required scope');
      }
      return { organization, application, role: null };
    }

    const role = await this.roleIn(manager, principal, organization.id);
    if (!role) {
      throw ApiError.notFound(resource);
    }
    this.assertRolePermission(role, permission);
    return { organization, application, role };
  }

  async requireChannel(
    principal: AdminPrincipal,
    channelId: string,
    permission: Permission,
    manager: EntityManager = this.dataSource.manager,
  ): Promise<ApplicationAccess & { channel: ChannelEntity }> {
    const channel = await manager.findOneBy(ChannelEntity, { id: channelId });
    if (!channel) {
      throw ApiError.notFound('Channel');
    }
    const access = await this.requireApplication(
      principal,
      channel.applicationId,
      permission,
      manager,
      'Channel',
    );
    return { ...access, channel };
  }

  /**
   * Loads a release, optionally locking its row (`FOR UPDATE`) inside the
   * caller's transaction, and authorizes against its application.
   */
  async requireRelease(
    principal: AdminPrincipal,
    releaseId: string,
    permission: Permission,
    manager: EntityManager = this.dataSource.manager,
    lock = false,
  ): Promise<ApplicationAccess & { release: ReleaseEntity }> {
    const query = manager
      .getRepository(ReleaseEntity)
      .createQueryBuilder('r')
      .where('r.id = :releaseId', { releaseId });
    if (lock) {
      query.setLock('pessimistic_write');
    }
    const release = await query.getOne();
    if (!release) {
      throw ApiError.notFound('Release');
    }
    const access = await this.requireApplication(
      principal,
      release.applicationId,
      permission,
      manager,
      'Release',
    );
    return { ...access, release };
  }

  async requireArtifact(
    principal: AdminPrincipal,
    artifactId: string,
    permission: Permission,
    manager: EntityManager = this.dataSource.manager,
  ): Promise<ApplicationAccess & { artifact: ArtifactEntity }> {
    const artifact = await manager.findOneBy(ArtifactEntity, { id: artifactId });
    if (!artifact) {
      throw ApiError.notFound('Artifact');
    }
    const access = await this.requireApplication(
      principal,
      artifact.applicationId,
      permission,
      manager,
      'Artifact',
    );
    return { ...access, artifact };
  }

  async requireSigningKey(
    principal: UserPrincipal,
    signingKeyId: string,
    permission: Permission,
  ): Promise<ApplicationAccess & { signingKey: SigningKeyEntity }> {
    const signingKey = await this.dataSource.manager.findOneBy(SigningKeyEntity, {
      id: signingKeyId,
    });
    if (!signingKey) {
      throw ApiError.notFound('Signing key');
    }
    const access = await this.requireApplication(
      principal,
      signingKey.applicationId,
      permission,
      this.dataSource.manager,
      'Signing key',
    );
    return { ...access, signingKey };
  }

  /** Resolves an enrollment token's tenant through its application (ADR 0016). */
  async requireEnrollmentToken(
    principal: UserPrincipal,
    tokenId: string,
    permission: Permission,
    manager: EntityManager = this.dataSource.manager,
  ): Promise<ApplicationAccess & { enrollmentToken: EnrollmentTokenEntity }> {
    const enrollmentToken = await manager.findOneBy(EnrollmentTokenEntity, { id: tokenId });
    if (!enrollmentToken) {
      throw ApiError.notFound('Enrollment token');
    }
    const access = await this.requireApplication(
      principal,
      enrollmentToken.applicationId,
      permission,
      manager,
      'Enrollment token',
    );
    return { ...access, enrollmentToken };
  }

  async requireApiKey(
    principal: UserPrincipal,
    apiKeyId: string,
    permission: Permission,
  ): Promise<OrganizationAccess & { apiKey: ApiKeyEntity }> {
    const apiKey = await this.dataSource.manager.findOneBy(ApiKeyEntity, { id: apiKeyId });
    if (!apiKey) {
      throw ApiError.notFound('API key');
    }
    try {
      const access = await this.requireOrganization(principal, apiKey.organizationId, permission);
      return { ...access, apiKey };
    } catch (error) {
      if (error instanceof ApiError && error.code === 'not_found') {
        throw ApiError.notFound('API key');
      }
      throw error;
    }
  }

  private async roleIn(
    manager: EntityManager,
    principal: UserPrincipal,
    organizationId: string,
  ): Promise<Role | null> {
    const membership = await manager.findOneBy(MembershipEntity, {
      organizationId,
      userId: principal.userId,
    });
    if (!membership || !isRole(membership.role)) {
      return null;
    }
    return membership.role;
  }

  private assertRolePermission(role: Role, permission: Permission): void {
    if (!hasPermission(role, permission)) {
      throw ApiError.forbidden();
    }
  }
}
