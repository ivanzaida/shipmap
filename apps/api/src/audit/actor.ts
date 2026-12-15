import type { Principal } from '../auth/principal';
import type { AuditActor } from './audit.service';

export function auditActor(principal: Principal): AuditActor {
  return principal.kind === 'user'
    ? { type: 'user', id: principal.userId }
    : { type: 'api_key', id: principal.apiKeyId };
}
