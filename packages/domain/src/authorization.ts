/**
 * Organization roles and the explicit capability matrix from HANDOVER §5.
 *
 * Callers check permissions, never role names, so the matrix stays the single
 * source of truth for who may do what.
 */

export const ROLES = ['owner', 'admin', 'publisher', 'analyst', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  'organization.manage',
  'organization.read',
  'members.manage',
  'members.read',
  'credentials.manage',
  'applications.manage',
  'applications.read',
  'releases.write',
  'releases.publish',
  'releases.read',
  'metrics.read',
  'audit.read',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const ROLE_PERMISSIONS: Readonly<Record<Role, ReadonlySet<Permission>>> = {
  owner: new Set<Permission>(PERMISSIONS),
  admin: new Set<Permission>([
    'organization.read',
    'members.manage',
    'members.read',
    'credentials.manage',
    'applications.manage',
    'applications.read',
    'releases.write',
    'releases.publish',
    'releases.read',
    'metrics.read',
    'audit.read',
  ]),
  publisher: new Set<Permission>([
    'organization.read',
    'members.read',
    'applications.read',
    'releases.write',
    'releases.publish',
    'releases.read',
    'metrics.read',
  ]),
  analyst: new Set<Permission>([
    'organization.read',
    'members.read',
    'applications.read',
    'releases.read',
    'metrics.read',
  ]),
  viewer: new Set<Permission>([
    'organization.read',
    'members.read',
    'applications.read',
    'releases.read',
  ]),
};

export function isRole(value: string): value is Role {
  return (ROLES as readonly string[]).includes(value);
}

export function hasPermission(role: Role, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].has(permission);
}

export function permissionsFor(role: Role): Permission[] {
  return PERMISSIONS.filter((permission) => ROLE_PERMISSIONS[role].has(permission));
}

/**
 * Scopes a CI API key may carry. Keys are bound to one application and can
 * never manage members, credentials or applications.
 */
export const API_KEY_SCOPES = ['releases.read', 'releases.write', 'releases.publish'] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

export type MembershipChangeDenial =
  | 'insufficient_permission'
  | 'cannot_grant_owner'
  | 'cannot_modify_owner'
  | 'cannot_change_own_role'
  | 'last_owner';

export interface MembershipChange {
  actorRole: Role;
  actorIsTarget: boolean;
  /** Current role of the target, or null when adding a new member. */
  targetCurrentRole: Role | null;
  /** Requested role, or null when removing the member. */
  targetNewRole: Role | null;
  /** Owners in the organization before the change. */
  ownerCount: number;
}

/**
 * Decides whether a membership add, role change or removal is allowed.
 *
 * - Only owners manage ownership: admins cannot grant the owner role or modify
 *   or remove an existing owner.
 * - Nobody changes their own role (prevents self-escalation); leaving is a
 *   removal and is allowed subject to the last-owner rule.
 * - The last owner can neither be demoted nor removed.
 */
export function evaluateMembershipChange(change: MembershipChange): MembershipChangeDenial | null {
  const { actorRole, actorIsTarget, targetCurrentRole, targetNewRole, ownerCount } = change;
  const isSelfRemoval = actorIsTarget && targetNewRole === null;

  if (!isSelfRemoval && !hasPermission(actorRole, 'members.manage')) {
    return 'insufficient_permission';
  }
  if (actorIsTarget && targetNewRole !== null && targetNewRole !== targetCurrentRole) {
    return 'cannot_change_own_role';
  }
  if (actorRole !== 'owner') {
    // Acting on an existing owner (even keeping the role) is modifying it.
    if (targetNewRole === 'owner' && targetCurrentRole !== 'owner') {
      return 'cannot_grant_owner';
    }
    if (targetCurrentRole === 'owner' && !actorIsTarget) {
      return 'cannot_modify_owner';
    }
  }

  const losesOwner = targetCurrentRole === 'owner' && targetNewRole !== 'owner';
  if (losesOwner && ownerCount <= 1) {
    return 'last_owner';
  }
  return null;
}
