import { describe, expect, it } from 'vitest';
import {
  PERMISSIONS,
  ROLES,
  evaluateMembershipChange,
  hasPermission,
  isRole,
  type Permission,
  type Role,
} from './authorization';

/** HANDOVER §5 capability matrix, written out independently of the code. */
const EXPECTED: Record<Permission, Role[]> = {
  'organization.manage': ['owner'],
  'organization.read': ['owner', 'admin', 'publisher', 'analyst', 'viewer'],
  'members.manage': ['owner', 'admin'],
  'members.read': ['owner', 'admin', 'publisher', 'analyst', 'viewer'],
  'credentials.manage': ['owner', 'admin'],
  'applications.manage': ['owner', 'admin'],
  'applications.read': ['owner', 'admin', 'publisher', 'analyst', 'viewer'],
  'releases.write': ['owner', 'admin', 'publisher'],
  'releases.publish': ['owner', 'admin', 'publisher'],
  'releases.read': ['owner', 'admin', 'publisher', 'analyst', 'viewer'],
  'metrics.read': ['owner', 'admin', 'publisher', 'analyst'],
  'audit.read': ['owner', 'admin'],
};

describe('role capability matrix', () => {
  for (const permission of PERMISSIONS) {
    for (const role of ROLES) {
      const expected = EXPECTED[permission].includes(role);
      it(`${role} ${expected ? 'has' : 'lacks'} ${permission}`, () => {
        expect(hasPermission(role, permission)).toBe(expected);
      });
    }
  }

  it('recognizes only known roles', () => {
    expect(isRole('owner')).toBe(true);
    expect(isRole('superuser')).toBe(false);
    expect(isRole('Owner')).toBe(false);
  });
});

describe('evaluateMembershipChange', () => {
  const base = { actorIsTarget: false, ownerCount: 2 } as const;

  it('lets an owner grant ownership', () => {
    expect(
      evaluateMembershipChange({
        ...base,
        actorRole: 'owner',
        targetCurrentRole: 'admin',
        targetNewRole: 'owner',
      }),
    ).toBeNull();
  });

  it('forbids admins from granting ownership', () => {
    expect(
      evaluateMembershipChange({
        ...base,
        actorRole: 'admin',
        targetCurrentRole: null,
        targetNewRole: 'owner',
      }),
    ).toBe('cannot_grant_owner');
  });

  it('forbids admins from demoting or removing an owner', () => {
    expect(
      evaluateMembershipChange({
        ...base,
        actorRole: 'admin',
        targetCurrentRole: 'owner',
        targetNewRole: 'viewer',
      }),
    ).toBe('cannot_modify_owner');
    expect(
      evaluateMembershipChange({
        ...base,
        actorRole: 'admin',
        targetCurrentRole: 'owner',
        targetNewRole: null,
      }),
    ).toBe('cannot_modify_owner');
    // e.g. reissuing a pending owner's activation token
    expect(
      evaluateMembershipChange({
        ...base,
        actorRole: 'admin',
        targetCurrentRole: 'owner',
        targetNewRole: 'owner',
      }),
    ).toBe('cannot_modify_owner');
  });

  it('lets admins manage non-owner members', () => {
    expect(
      evaluateMembershipChange({
        ...base,
        actorRole: 'admin',
        targetCurrentRole: 'viewer',
        targetNewRole: 'admin',
      }),
    ).toBeNull();
  });

  it('forbids changing your own role, including self-escalation', () => {
    expect(
      evaluateMembershipChange({
        ...base,
        actorRole: 'admin',
        actorIsTarget: true,
        targetCurrentRole: 'admin',
        targetNewRole: 'owner',
      }),
    ).toBe('cannot_change_own_role');
    expect(
      evaluateMembershipChange({
        ...base,
        actorRole: 'owner',
        actorIsTarget: true,
        targetCurrentRole: 'owner',
        targetNewRole: 'viewer',
      }),
    ).toBe('cannot_change_own_role');
  });

  it('forbids members without members.manage from changing others', () => {
    for (const actorRole of ['publisher', 'analyst', 'viewer'] as const) {
      expect(
        evaluateMembershipChange({
          ...base,
          actorRole,
          targetCurrentRole: 'viewer',
          targetNewRole: null,
        }),
      ).toBe('insufficient_permission');
    }
  });

  it('lets any member leave unless they are the last owner', () => {
    expect(
      evaluateMembershipChange({
        actorRole: 'viewer',
        actorIsTarget: true,
        targetCurrentRole: 'viewer',
        targetNewRole: null,
        ownerCount: 1,
      }),
    ).toBeNull();
    expect(
      evaluateMembershipChange({
        actorRole: 'owner',
        actorIsTarget: true,
        targetCurrentRole: 'owner',
        targetNewRole: null,
        ownerCount: 1,
      }),
    ).toBe('last_owner');
  });

  it('protects the last owner from demotion or removal by another owner', () => {
    // A second owner cannot exist when ownerCount is 1, but the guard must not
    // depend on the caller's bookkeeping being consistent.
    expect(
      evaluateMembershipChange({
        actorRole: 'owner',
        actorIsTarget: false,
        targetCurrentRole: 'owner',
        targetNewRole: 'admin',
        ownerCount: 1,
      }),
    ).toBe('last_owner');
    expect(
      evaluateMembershipChange({
        actorRole: 'owner',
        actorIsTarget: false,
        targetCurrentRole: 'owner',
        targetNewRole: 'admin',
        ownerCount: 2,
      }),
    ).toBeNull();
  });
});
