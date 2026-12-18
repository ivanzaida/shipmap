import { describe, expect, it } from 'vitest';
import {
  evaluateDisableUser,
  evaluateInstanceAdminChange,
  statusAfterEnable,
} from './instance-admin';

describe('evaluateDisableUser', () => {
  const base = {
    actorIsTarget: false,
    targetIsActiveAdmin: false,
    activeAdminCount: 1,
    soleOwnerOrganizationCount: 0,
  };

  it('allows disabling an ordinary account', () => {
    expect(evaluateDisableUser(base)).toBeNull();
  });

  it('refuses to disable oneself, before any other rule', () => {
    expect(
      evaluateDisableUser({ ...base, actorIsTarget: true, soleOwnerOrganizationCount: 2 }),
    ).toBe('cannot_disable_self');
  });

  it('refuses to disable the last active instance administrator', () => {
    expect(evaluateDisableUser({ ...base, targetIsActiveAdmin: true, activeAdminCount: 1 })).toBe(
      'last_instance_admin',
    );
    expect(
      evaluateDisableUser({ ...base, targetIsActiveAdmin: true, activeAdminCount: 2 }),
    ).toBeNull();
  });

  it('refuses while the account is the only active owner of an organization', () => {
    expect(evaluateDisableUser({ ...base, soleOwnerOrganizationCount: 1 })).toBe('sole_owner');
  });
});

describe('evaluateInstanceAdminChange', () => {
  it('grants only to active accounts', () => {
    const grant = { grant: true, targetIsAdmin: false, activeAdminCount: 1 };
    expect(evaluateInstanceAdminChange({ ...grant, targetStatus: 'active' })).toBeNull();
    expect(evaluateInstanceAdminChange({ ...grant, targetStatus: 'pending' })).toBe(
      'user_not_active',
    );
    expect(evaluateInstanceAdminChange({ ...grant, targetStatus: 'disabled' })).toBe(
      'user_not_active',
    );
  });

  it('treats granting to an existing administrator as a no-op', () => {
    expect(
      evaluateInstanceAdminChange({
        grant: true,
        targetIsAdmin: true,
        targetStatus: 'disabled',
        activeAdminCount: 1,
      }),
    ).toBeNull();
  });

  it('never revokes the last active administrator', () => {
    const revoke = { grant: false, targetIsAdmin: true, targetStatus: 'active' } as const;
    expect(evaluateInstanceAdminChange({ ...revoke, activeAdminCount: 1 })).toBe(
      'last_instance_admin',
    );
    expect(evaluateInstanceAdminChange({ ...revoke, activeAdminCount: 2 })).toBeNull();
  });

  it('may revoke the flag of a disabled administrator', () => {
    expect(
      evaluateInstanceAdminChange({
        grant: false,
        targetIsAdmin: true,
        targetStatus: 'disabled',
        activeAdminCount: 1,
      }),
    ).toBeNull();
  });
});

describe('statusAfterEnable', () => {
  it('returns accounts with a password to active and the rest to pending', () => {
    expect(statusAfterEnable(true)).toBe('active');
    expect(statusAfterEnable(false)).toBe('pending');
  });
});
