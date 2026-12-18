import { Injectable } from '@nestjs/common';
import { AuditLogEntity, type AuditActorType } from '@shipmap/database';
import type { EntityManager } from 'typeorm';

export interface AuditActor {
  type: AuditActorType;
  id: string | null;
}

export interface AuditEntryInput {
  organizationId: string | null;
  /**
   * The application the entry concerns, or null for organization-level
   * changes (members, the organization itself). Required so every new call
   * decides; the audit log is filtered by it.
   */
  applicationId: string | null;
  actor: AuditActor;
  action: string;
  resourceType: string;
  resourceId: string | null;
  requestId: string | null;
  /** Sanitized before/after values. Never pass credentials or secrets. */
  details?: Record<string, unknown>;
}

const FORBIDDEN_DETAIL_KEYS = /password|secret|token|hash/i;

/**
 * Writes audit records inside the caller's transaction so a mutation and its
 * audit entry commit or roll back together.
 */
@Injectable()
export class AuditService {
  async record(manager: EntityManager, entry: AuditEntryInput): Promise<void> {
    const details = entry.details ?? {};
    for (const key of Object.keys(details)) {
      if (FORBIDDEN_DETAIL_KEYS.test(key)) {
        throw new Error(`Audit details must not contain credential field "${key}"`);
      }
    }
    const record = manager.create(AuditLogEntity, {
      organizationId: entry.organizationId,
      applicationId: entry.applicationId,
      actorType: entry.actor.type,
      actorId: entry.actor.id,
      action: entry.action,
      resourceType: entry.resourceType,
      resourceId: entry.resourceId,
      requestId: entry.requestId,
    });
    record.details = details;
    await manager.save(record);
  }
}
