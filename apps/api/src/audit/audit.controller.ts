import { Controller, Get, Inject, Param, Query } from '@nestjs/common';
import { AuditQuerySchema, type AuditEntry, type AuditQuery, type Page } from '@shipmap/contracts';
import { AuditLogEntity } from '@shipmap/database';
import type { DataSource } from 'typeorm';
import { AccessService } from '../access/access.service';
import { CurrentActor, type Actor } from '../auth/current.decorator';
import { toAuditEntry } from '../common/mappers';
import { decodeCursor, toPage } from '../common/pagination';
import { uuidParam } from '../common/uuid.pipe';
import { parseInput } from '../common/validation';
import { DATA_SOURCE } from '../providers';

@Controller('organizations/:orgId/audit')
export class AuditController {
  constructor(
    @Inject(DATA_SOURCE) private readonly dataSource: DataSource,
    private readonly access: AccessService,
  ) {}

  /** Newest first. */
  @Get()
  async list(
    @CurrentActor() actor: Actor,
    @Param('orgId', uuidParam('orgId')) orgId: string,
    @Query() rawQuery: unknown,
  ): Promise<Page<AuditEntry>> {
    const query = parseInput(AuditQuerySchema, rawQuery);
    await this.access.requireOrganization(actor.principal, orgId, 'audit.read');
    const cursor = decodeCursor(query.cursor);
    const builder = this.dataSource
      .getRepository(AuditLogEntity)
      .createQueryBuilder('l')
      .where('l.organization_id = :orgId', { orgId })
      .orderBy('l.created_at', 'DESC')
      .addOrderBy('l.id', 'DESC')
      .limit(query.limit + 1);
    if (cursor) {
      builder.andWhere('(l.created_at, l.id) < (:t, :i)', { t: cursor.createdAt, i: cursor.id });
    }
    if (query.from !== undefined) {
      builder.andWhere('l.created_at >= :from', { from: new Date(query.from) });
    }
    if (query.to !== undefined) {
      builder.andWhere('l.created_at < :to', { to: new Date(query.to) });
    }
    const filters: [keyof Omit<AuditQuery, 'limit' | 'cursor' | 'from' | 'to'>, string][] = [
      ['applicationId', 'l.application_id'],
      ['action', 'l.action'],
      ['actorType', 'l.actor_type'],
      ['actorId', 'l.actor_id'],
      ['resourceType', 'l.resource_type'],
      ['resourceId', 'l.resource_id'],
    ];
    for (const [field, column] of filters) {
      const value = query[field];
      if (value !== undefined) {
        builder.andWhere(`${column} = :${field}`, { [field]: value });
      }
    }
    return toPage(await builder.getMany(), query.limit, toAuditEntry);
  }
}
