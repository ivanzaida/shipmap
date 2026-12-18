# ADR 0022: A proven mailbox before an account joins another organization

- **Status:** Accepted
- **Date:** 2026-12-18
- **Refines:** ADR 0002 (tenant model), ADR 0012 (email), ADR 0018 (instance
  administrator)

## Context

Accounts are instance-wide and keyed by email address; an organization adds a
member by email (ADR 0002). Adding an address with no account creates a
pending account and, until now, always returned its activation token to the
person adding it, even when the token was also emailed.

An independent security review (2026-12-18) showed a cross-tenant takeover:

1. Any signed-in user creates an organization of their own (that is allowed:
   self-hosted teams create organizations freely).
2. They add `cto@victim.example` and receive the new account's activation
   token in the response.
3. They activate it with a password of their choice. An active account for
   that address now exists that its real owner never touched.
4. When the victim's organization later adds that address, `add` finds the
   existing account and attaches the membership to it: the attacker now holds
   whatever role the victim granted.

Keeping the account pending with the token works too, and reissuing a token
for a shared pending account was already refused for the same reason
(`pending_account_shared`), but the first token from `add` was not.

Nothing in the flow proved that whoever controls the account controls the
mailbox.

## Decision

### 1. A proven mailbox is recorded per account

`users.email_verified_at` is set when, and only when, control of the mailbox
is shown:

- activating with a token that was only **emailed** (never shown to anyone),
- completing a password reset whose token was **emailed** (`POST
/v1/auth/password-reset`),
- creating the bootstrap owner (the operator sets it up on the server),
- an instance administrator confirming it explicitly
  (`POST /v1/admin/users/{userId}/verify-email`, audited as
  `user.email_verified`), for instances without email where the
  administrator knows the person.

A token handed to someone else does not count: activating with a token that
was returned to the person who added the member, or resetting with a token an
administrator issued, leaves the address unproven. Two flags remember where a
live token went (`activation_token_disclosed`, `password_reset_via_email`).

### 2. Only proven or untouched accounts can be added by another organization

Adding an existing account to an organization is refused with 409
`account_unverified` unless:

- its mailbox is proven, or
- it is still pending and its activation token was never shown to anyone
  (only emailed), so nobody but the mailbox can activate it.

The refusal says what to do: the person proves the address by resetting
their password by email, or an instance administrator confirms it.

### 3. Tokens go to the mailbox when email works

When the invitation (or a reissued one) is queued as email, the response no
longer contains the activation token; the dashboard says the invitation was
emailed. With email off, the token is still returned, since there is no other
way to deliver it, and the account stays unproven until an administrator
confirms it.

### 4. Existing data

The migration treats existing active and disabled accounts as proven (their
history cannot be reconstructed, and refusing every existing account would
break working instances) and existing pending accounts as disclosed (their
tokens were returned to whoever added them). Operators who suspect an
account was taken over before this change can disable it (ADR 0018).

## Consequences

- The takeover above fails at step 4: the attacker's account is unproven, so
  the victim's organization cannot add it, and the dashboard explains why.
- On instances without email, sharing a person between organizations needs an
  instance administrator once per account. Single-organization instances,
  the common case, are unaffected.
- Organization creation stays open; restricting it would not close the hole on
  its own (an organization owner could still invite arbitrary addresses).
- Invitation email is still sent to any address an owner or admin types; a
  per-organization rate limit for invitations is separate follow-up work.

## Alternatives considered

- **Per-organization invitations accepted by the invitee:** the takeover is
  about who controls the account, not about accepting; an attacker who owns
  the account would simply accept. Mailbox proof is the missing fact either
  way, so invitations were not remodelled.
- **Refusing every unproven account, pending or not:** would also block two
  organizations inviting the same new person by email before they activate,
  although nobody but the mailbox holds that token.
- **Restricting organization creation to administrators:** limits who can
  attack but not the mechanism, and conflicts with how self-hosted teams use
  organizations.
