import { AuditLogEntity, UserEntity } from '@shipmap/database';
import { normalizeEmail } from '@shipmap/domain';
import type { DataSource } from 'typeorm';
import { lockInstanceAdmins } from '../admin/instance-admin-lock';

export class GrantInstanceAdminError extends Error {
  constructor(
    readonly reason: 'invalid_input' | 'not_found' | 'not_active',
    message: string,
  ) {
    super(message);
    this.name = 'GrantInstanceAdminError';
  }
}

export interface GrantInstanceAdminResult {
  userId: string;
  /** False when the account already was an instance administrator. */
  changed: boolean;
}

/**
 * Makes an active account an instance administrator (ADR 0018). Run by the
 * operator from the server with database access, never over HTTP: it is how
 * an existing installation gets its first administrator and how one recovers
 * if every administrator is locked out. Audited as a system action.
 */
export async function grantInstanceAdmin(
  dataSource: DataSource,
  email: string,
): Promise<GrantInstanceAdminResult> {
  const normalized = normalizeEmail(email);
  if (!normalized) {
    throw new GrantInstanceAdminError('invalid_input', 'A valid email address is required');
  }
  return dataSource.transaction(async (manager) => {
    await lockInstanceAdmins(manager);
    const user = await manager
      .getRepository(UserEntity)
      .createQueryBuilder('u')
      .setLock('pessimistic_write')
      .where('u.email_normalized = :email', { email: normalized })
      .getOne();
    if (!user) {
      throw new GrantInstanceAdminError('not_found', 'No account has this email address');
    }
    if (user.status !== 'active') {
      throw new GrantInstanceAdminError(
        'not_active',
        `The account is ${user.status}; only an active account can be an instance administrator`,
      );
    }
    if (user.isInstanceAdmin) {
      return { userId: user.id, changed: false };
    }
    await manager.update(UserEntity, { id: user.id }, { isInstanceAdmin: true });
    const audit = manager.create(AuditLogEntity, {
      organizationId: null,
      actorType: 'system',
      actorId: null,
      action: 'user.instance_admin_granted',
      resourceType: 'user',
      resourceId: user.id,
      requestId: null,
    });
    audit.details = { via: 'cli' };
    await manager.save(audit);
    return { userId: user.id, changed: true };
  });
}
