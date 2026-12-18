/**
 * Instance administration rules (ADR 0018). An instance administrator manages
 * accounts across the whole server; organization roles are separate and stay
 * unchanged.
 */

export type AccountStatus = 'pending' | 'active' | 'disabled';

export type DisableUserDenial =
  /** An administrator cannot disable their own account. */
  | 'cannot_disable_self'
  /** Disabling would leave no active instance administrator. */
  | 'last_instance_admin'
  /** The account is the only active owner of at least one organization. */
  | 'sole_owner';

export interface DisableUserInput {
  actorIsTarget: boolean;
  /** Whether the target is an active instance administrator now. */
  targetIsActiveAdmin: boolean;
  /** Active instance administrators, the target included. */
  activeAdminCount: number;
  /** Organizations where no active owner other than the target would remain. */
  soleOwnerOrganizationCount: number;
}

/**
 * Whether an instance administrator may disable an account. Disabling never
 * transfers ownership implicitly: the caller must make someone else an owner
 * of each organization first.
 */
export function evaluateDisableUser(input: DisableUserInput): DisableUserDenial | null {
  if (input.actorIsTarget) {
    return 'cannot_disable_self';
  }
  if (input.targetIsActiveAdmin && input.activeAdminCount <= 1) {
    return 'last_instance_admin';
  }
  if (input.soleOwnerOrganizationCount > 0) {
    return 'sole_owner';
  }
  return null;
}

export type InstanceAdminChangeDenial =
  /** Only an active account can become an instance administrator. */
  | 'user_not_active'
  /** Revoking would leave no active instance administrator. */
  | 'last_instance_admin';

export interface InstanceAdminChangeInput {
  grant: boolean;
  targetStatus: AccountStatus;
  targetIsAdmin: boolean;
  /** Active instance administrators, the target included if it is one. */
  activeAdminCount: number;
}

/** Whether the instance administrator flag may be granted or revoked. */
export function evaluateInstanceAdminChange(
  input: InstanceAdminChangeInput,
): InstanceAdminChangeDenial | null {
  if (input.grant) {
    return input.targetIsAdmin || input.targetStatus === 'active' ? null : 'user_not_active';
  }
  if (input.targetIsAdmin && input.targetStatus === 'active' && input.activeAdminCount <= 1) {
    return 'last_instance_admin';
  }
  return null;
}

/**
 * The status an account returns to when it is enabled again: active if it
 * ever set a password, otherwise pending (it then needs a new activation).
 */
export function statusAfterEnable(hasPassword: boolean): Exclude<AccountStatus, 'disabled'> {
  return hasPassword ? 'active' : 'pending';
}
