# ADR 0018: Instance administrator

- **Status:** Accepted
- **Date:** 2026-12-18
- **Refines:** ADR 0002 (tenant model), ADR 0012 (email delivery)

## Context

Shipmap is self-hosted, but every role belongs to an organization (ADR 0002).
Nobody looks after the server's accounts as a whole, which leaves three gaps:

1. **Accounts cannot be disabled.** When someone leaves, their account keeps
   working. Organization owners can remove a membership, but not stop the
   account from signing in, and someone who belongs to several organizations
   stays reachable through the others.
2. **No password recovery while email is off.** The emailed reset (ADR 0012)
   is the only way back in, and email is optional.
3. **Sessions are invisible.** A user can sign out of every other session at
   once, but cannot see which sessions exist or end just one of them.

## Decision

### 1. The instance administrator flag

- `users.is_instance_admin` marks an instance administrator. It is not an
  organization role: it grants no access to any organization's data, and
  organization roles do not grant it. Both stay as they are.
- Instance administrators manage accounts only: list and inspect them,
  disable and enable them, issue password-reset tokens, grant and revoke the
  flag, and read the instance-level audit log: entries with no organization
  and the history of deleted organizations (ADR 0019), which no member can
  read any more; each entry carries `organizationId`. Anything inside an
  existing organization still needs a membership.
- Only an active account can be granted the flag (a pending one is refused by
  the API and by a database check).
- **There is never zero active administrators once one exists.** Revoking the
  flag, and disabling an administrator, are refused (409
  `last_instance_admin`) when it would leave none. These changes serialize on
  one PostgreSQL advisory lock, and a deferred constraint trigger refuses any
  write (including direct SQL) that leaves no active administrator. A disabled
  administrator does not count; its flag may be revoked.
- An administrator may revoke their own flag while another active
  administrator remains, but cannot disable their own account (403
  `cannot_disable_self`).

### 2. How the first administrator is made

Two paths, both run on the server by someone with database access, neither
reachable over HTTP:

- **New installations:** `npm run bootstrap:owner -w @shipmap/api` already
  creates the first account and organization once per database; that account
  now also becomes the first instance administrator.
- **Existing installations, and recovery:**
  `npm run admin:grant -w @shipmap/api -- --email <email>` grants the flag to
  an existing active account. It is idempotent, audited as a `system` action
  and works at any time, so an operator can recover when every administrator
  is locked out.

Rejected: an environment variable naming an administrator email (anyone who
registers or is invited with that address first would become one), and the
first registered user (Shipmap has no self-registration; and a race at
install time would decide who owns the server). The migration grants nobody
the flag: an upgrade must not silently hand out instance-wide power.

### 3. Disabling and enabling accounts

- `POST /v1/admin/users/{userId}/disable` sets the status to `disabled`, stamps
  `disabled_at`, erases any pending activation or password-reset token, and
  revokes every live session, which also invalidates every refresh token and
  access token issued for them. The account's memberships and every audit
  entry stay. A database check keeps disabled accounts free of tokens.
- Sign-in with the right password answers 403 `account_disabled`; a wrong
  password still answers 401 `invalid_credentials`, so the status is told
  only to whoever already knows the password.
- **Organizations are never left without an owner silently: the API refuses,
  it does not transfer.** Disabling answers 409 `sole_owner`, with the
  affected organizations in `details.organizations`, when the account is the
  only active owner of an organization. A disabled or pending co-owner does
  not count. Someone must first make another active member an owner there.
  We chose refusal over automatic transfer because choosing a new owner is an
  organization decision, and an instance administrator may not even belong to
  it.
- `POST /v1/admin/users/{userId}/enable` returns an account that has a
  password to `active` and one that never activated to `pending`; its old
  activation token stays erased, so an organization admin issues a new one.
  Revoked sessions are not restored.
- Disabling a disabled account and enabling an enabled one are no-ops. CI API
  keys the account created belong to their application and keep working;
  organization admins revoke them separately.
- Both actions are audited (`user.disabled`, `user.enabled`) at instance
  level, with the administrator as actor.

### 4. Password reset without email

- `POST /v1/admin/users/{userId}/password-reset` issues the same token as the
  emailed reset of ADR 0012: 256 random bits, only its SHA-256 hash stored,
  valid one hour, replacing any earlier unused one, usable once, and
  completing it through `POST /v1/auth/password-reset/complete` signs out
  every session of the account.
- The response carries the token once, plus `resetUrl`
  (`PUBLIC_URL/reset-password#token=…`, the token in the fragment) when
  `PUBLIC_URL` is set. The administrator hands it over out of band. Only
  active accounts qualify (409 `user_not_active`).
- The token is never logged or audited; `user.password_reset_issued` records
  who issued it and when it expires.
- It works whether or not email is on. With email on, completing it still
  queues the "password changed" notice.

### 5. Own sessions

- `GET /v1/me/sessions` lists the caller's live sessions (not revoked, not
  expired), newest first, at most 200: id, creation, last use (sign-in or
  token refresh), expiry, the User-Agent sent at sign-in and whether it is the
  session of the request. The User-Agent (control characters removed, at most
  512 characters, in the new `auth_sessions.user_agent`) lets the dashboard
  show a device label such as "Chrome on Windows". No network address is
  stored for sessions.
- `DELETE /v1/me/sessions/{sessionId}` revokes one of the caller's own live
  sessions, the current one included. Someone else's session, an unknown id
  and an already revoked one all answer 404.
- Users manage only their own sessions. Administrators end another user's
  sessions only by disabling the account (or, indirectly, by a password reset).

The account list shows, per account, its memberships (organization and role)
and `lastSignInAt`, the start of its newest session (revoked or not), so the
list needs no second request per row.

### 6. Routes and authorization

All routes under `/v1/admin` need a user session whose account is active and
flagged; the service re-checks this inside each transaction. API keys and
installation credentials get 403 `user_credentials_required`, other users
403 `instance_admin_required`. `GET /v1/me` reports `user.instanceAdmin` so the
dashboard can show the screens; the dashboard never relies on that for
authorization.

## Consequences

- An instance administrator can take over any account by issuing a reset
  token and using it, including the owners of every organization. This is the
  point of the role; it is recorded in the threat model, the action is
  audited, and the account holder learns of it when signed out (and by email
  when email is on).
- Instance-level audit entries have no organization, so organization audit
  logs do not show that a member was disabled; the member list shows the
  status.
- Deleting an organization removes its memberships, so its former sole owner
  can be disabled afterwards; a deletion that races a disable is skipped by
  the disable's row lock.
- `apps/web/src/auth/permissions.ts` does not model the flag; the dashboard
  screens for it come later from a design.
