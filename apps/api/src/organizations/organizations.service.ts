import { Inject, Injectable } from '@nestjs/common';
import type {
  CreateOrganizationRequest,
  MeResponse,
  Organization,
  Page,
  PageQuery,
  RoleName,
  UpdateOrganizationRequest,
} from '@shipmap/contracts';
import { MembershipEntity, OrganizationEntity, UserEntity } from '@shipmap/database';
import type { DataSource } from 'typeorm';
import { AccessService } from '../access/access.service';
import { AuditService } from '../audit/audit.service';
import type { Actor } from '../auth/current.decorator';
import { ApiError } from '../common/api-error';
import { uniqueViolation } from '../common/db-errors';
import { toOrganization } from '../common/mappers';
import { decodeCursor, toPage } from '../common/pagination';
import { DATA_SOURCE } from '../providers';

@Injectable()
export class OrganizationsService {
  constructor(
    @Inject(DATA_SOURCE) private readonly dataSource: DataSource,
    private readonly access: AccessService,
    private readonly audit: AuditService,
  ) {}

  async me(actor: Actor): Promise<MeResponse> {
    const user = await this.dataSource.manager.findOneByOrFail(UserEntity, {
      id: actor.principal.userId,
    });
    const rows = await this.dataSource
      .getRepository(MembershipEntity)
      .createQueryBuilder('m')
      .innerJoin(OrganizationEntity, 'o', 'o.id = m.organization_id')
      .select('o.id', 'id')
      .addSelect('o.slug', 'slug')
      .addSelect('o.name', 'name')
      .addSelect('m.role', 'role')
      .where('m.user_id = :userId', { userId: user.id })
      .orderBy('o.slug', 'ASC')
      .getRawMany<{ id: string; slug: string; name: string; role: RoleName }>();
    return {
      user: {
        id: user.id,
        email: user.emailNormalized,
        displayName: user.displayName,
        instanceAdmin: user.isInstanceAdmin,
      },
      memberships: rows.map((row) => ({
        organizationId: row.id,
        organizationSlug: row.slug,
        organizationName: row.name,
        role: row.role,
      })),
    };
  }

  async list(actor: Actor, query: PageQuery): Promise<Page<Organization>> {
    const cursor = decodeCursor(query.cursor);
    const builder = this.dataSource
      .getRepository(MembershipEntity)
      .createQueryBuilder('m')
      .innerJoin(OrganizationEntity, 'o', 'o.id = m.organization_id')
      .select('o.id', 'id')
      .addSelect('o.slug', 'slug')
      .addSelect('o.name', 'name')
      .addSelect('o.created_at', 'createdAt')
      .addSelect('m.role', 'role')
      .where('m.user_id = :userId', { userId: actor.principal.userId })
      .orderBy('o.created_at', 'ASC')
      .addOrderBy('o.id', 'ASC')
      .limit(query.limit + 1);
    if (cursor) {
      builder.andWhere('(o.created_at, o.id) > (:t, :i)', { t: cursor.createdAt, i: cursor.id });
    }
    const rows = await builder.getRawMany<{
      id: string;
      slug: string;
      name: string;
      createdAt: Date;
      role: RoleName;
    }>();
    return toPage(rows, query.limit, (row) => ({
      id: row.id,
      slug: row.slug,
      name: row.name,
      role: row.role,
      createdAt: row.createdAt.toISOString(),
    }));
  }

  async create(actor: Actor, input: CreateOrganizationRequest): Promise<Organization> {
    try {
      return await this.dataSource.transaction(async (manager) => {
        const organization = await manager.save(
          manager.create(OrganizationEntity, { slug: input.slug, name: input.name }),
        );
        await manager.insert(MembershipEntity, {
          organizationId: organization.id,
          userId: actor.principal.userId,
          role: 'owner',
        });
        await this.audit.record(manager, {
          organizationId: organization.id,
          applicationId: null,
          actor: { type: 'user', id: actor.principal.userId },
          action: 'organization.created',
          resourceType: 'organization',
          resourceId: organization.id,
          requestId: actor.requestId,
          details: { slug: organization.slug, name: organization.name },
        });
        return toOrganization(organization, 'owner');
      });
    } catch (error) {
      if (uniqueViolation(error) === 'UQ_organizations_slug') {
        throw ApiError.conflict('slug_taken', 'Organization slug is already in use');
      }
      throw error;
    }
  }

  async get(actor: Actor, organizationId: string): Promise<Organization> {
    const { organization, role } = await this.access.requireOrganization(
      actor.principal,
      organizationId,
      'organization.read',
    );
    return toOrganization(organization, role);
  }

  async update(
    actor: Actor,
    organizationId: string,
    input: UpdateOrganizationRequest,
  ): Promise<Organization> {
    return this.dataSource.transaction(async (manager) => {
      const { organization, role } = await this.access.requireOrganization(
        actor.principal,
        organizationId,
        'organization.manage',
        manager,
      );
      const before = organization.name;
      organization.name = input.name;
      const saved = await manager.save(organization);
      await this.audit.record(manager, {
        organizationId,
        applicationId: null,
        actor: { type: 'user', id: actor.principal.userId },
        action: 'organization.updated',
        resourceType: 'organization',
        resourceId: organizationId,
        requestId: actor.requestId,
        details: { before: { name: before }, after: { name: saved.name } },
      });
      return toOrganization(saved, role);
    });
  }
}
