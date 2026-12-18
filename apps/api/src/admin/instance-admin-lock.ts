import type { EntityManager } from 'typeorm';

/** Advisory lock key for changes to the set of active instance administrators. */
const INSTANCE_ADMINS_LOCK = 0x5348_4d41; // "SHMA"

/**
 * Serializes, until the transaction ends, every change that could remove an
 * active instance administrator (revoking the flag, disabling an account) so
 * two concurrent changes cannot both see "another admin remains" (ADR 0018).
 */
export async function lockInstanceAdmins(manager: EntityManager): Promise<void> {
  await manager.query('SELECT pg_advisory_xact_lock($1)', [INSTANCE_ADMINS_LOCK]);
}
