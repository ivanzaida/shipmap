import type { AdminPrincipal } from '../auth/principal';
import type { AuditActor } from './audit.service';

export function auditActor(principal: AdminPrincipal): AuditActor {
  return principal.kind === 'user'
    ? { type: 'user', id: principal.userId }
    : { type: 'api_key', id: principal.apiKeyId };
}
