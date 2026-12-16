import type { RoleName } from '@shipmap/contracts';

/**
 * UI-only mirror of the HANDOVER §5 capability matrix, used to hide actions a
 * role cannot perform. The API enforces every permission; this never grants
 * anything.
 */
export type UiCapability =
  | 'organization.manage'
  | 'members.manage'
  | 'applications.manage'
  | 'credentials.manage'
  | 'releases.publish'
  | 'metrics.read'
  | 'audit.read';

const ROLES_WITH: Record<UiCapability, readonly RoleName[]> = {
  'organization.manage': ['owner'],
  'members.manage': ['owner', 'admin'],
  'applications.manage': ['owner', 'admin'],
  'credentials.manage': ['owner', 'admin'],
  'releases.publish': ['owner', 'admin', 'publisher'],
  'metrics.read': ['owner', 'admin', 'publisher', 'analyst'],
  'audit.read': ['owner', 'admin'],
};

export function can(role: RoleName | null, capability: UiCapability): boolean {
  return role !== null && ROLES_WITH[capability].includes(role);
}
