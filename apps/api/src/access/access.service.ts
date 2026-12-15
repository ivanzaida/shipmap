import { Inject, Injectable } from '@nestjs/common';
import {
  ApiKeyEntity,
  ApplicationEntity,
  ChannelEntity,
  MembershipEntity,
  OrganizationEntity,
} from '@shipmap/database';
import { hasPermission, isRole, type Permission, type Role } from '@shipmap/domain';
import type { DataSource, EntityManager } from 'typeorm';
import type { UserPrincipal } from '../auth/principal';
import { ApiError } from '../common/api-error';
import { DATA_SOURCE } from '../providers';

export interface OrganizationAccess {
  organization: OrganizationEntity;
  role: Role;
}

export interface ApplicationAccess extends OrganizationAccess {
  application: ApplicationEntity;
}

/**
 * Resolves the tenant that actually owns a resource and checks the caller's
 * membership in it. Client-supplied organization IDs are never trusted alone.
 *
 * A resource that does not exist and a resource in a tenant the caller does
 * not belong to both produce the same 404, so IDs cannot be probed. Members
 * without the required permission receive 403.
 */
@Injectable()
export class AccessService {
  constructor(@Inject(DATA_SOURCE) private readonly dataSource: DataSource) {}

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
    this.assertPermission(role, permission);
    return { organization, role };
  }

  async requireApplication(
    principal: UserPrincipal,
    applicationId: string,
    permission: Permission,
    manager: EntityManager = this.dataSource.manager,
  ): Promise<ApplicationAccess> {
    const application = await manager.findOneBy(ApplicationEntity, { id: applicationId });
    if (!application) {
      throw ApiError.notFound('Application');
    }
    const organization = await manager.findOneByOrFail(OrganizationEntity, {
      id: application.organizationId,
    });
    const role = await this.roleIn(manager, principal, organization.id);
    if (!role) {
      throw ApiError.notFound('Application');
    }
    this.assertPermission(role, permission);
    return { organization, application, role };
  }

  async requireChannel(
    principal: UserPrincipal,
    channelId: string,
    permission: Permission,
  ): Promise<ApplicationAccess & { channel: ChannelEntity }> {
    const channel = await this.dataSource.manager.findOneBy(ChannelEntity, { id: channelId });
    if (!channel) {
      throw ApiError.notFound('Channel');
    }
    try {
      const access = await this.requireApplication(principal, channel.applicationId, permission);
      return { ...access, channel };
    } catch (error) {
      if (error instanceof ApiError && error.code === 'not_found') {
        throw ApiError.notFound('Channel');
      }
      throw error;
    }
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

  private assertPermission(role: Role, permission: Permission): void {
    if (!hasPermission(role, permission)) {
      throw ApiError.forbidden();
    }
  }
}
