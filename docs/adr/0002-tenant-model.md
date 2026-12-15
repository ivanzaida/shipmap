# ADR 0002: Organization-scoped tenancy with explicit permissions

- **Status:** Accepted
- **Date:** 2026-12-15

## Context

One Shipmap deployment must serve multiple applications owned by one team or
several tenants. The handover makes the organization the tenant boundary, a
many-to-many user/organization membership with roles, and requires that every
administrative read and write be scoped to a verified membership. A client
supplied organization or application ID must never be trusted on its own.

## Decision

- `Organization` is the tenant. Applications, channels, releases, signing keys,
  artifacts, installations and update telemetry belong to one organization
  through their application.
- Access is granted by a `Membership` between a user and an organization with a
  role. Roles are data about permissions, not scattered string comparisons;
  authorization helpers model capabilities explicitly (see the capability
  matrix in HANDOVER.md §5).
- Every resource route resolves the resource to its owning organization, then
  verifies the caller's membership and capability. Route parameters such as
  `:appId` or `:releaseId` are lookup keys, never authorization.
- Cross-tenant relationships are validated in services and constrained in the
  database (foreign keys and, where needed, composite keys carrying the
  organization/application ID).
- High-volume records (update attempts, installations, audit and outbox
  records) carry `organizationId` and/or `applicationId` alongside the
  narrower foreign key so queries and retention can be scoped without joins
  that risk crossing tenants.
- Bootstrap of the first owner is a one-time, explicit command. There is no
  implicit "first request becomes owner" path. The bootstrap route or command
  is disabled after use.
- Roles include Owner, Admin, Publisher, Analyst and Viewer. Admins cannot
  grant ownership, escalate their own privileges or remove the last owner.
- CI API keys are scoped per application and permission, stored as hashes,
  expire and can be revoked; their secret is displayed once. Installation
  credentials are scoped to one installation and are never treated as proof of
  a trusted device.

## Consequences

- Tenant isolation is a test gate for every new resource route: a member of
  organization A must receive a not-found/forbidden result when addressing a
  resource owned by organization B by guessing its ID.
- Every privileged mutation must be auditable with actor, tenant, action,
  resource, timestamp, request ID and sanitized before/after details.
- Queries require an explicit organization/application filter; repositories
  must not expose unscoped lookups to request handlers.

## Alternatives considered

- **Application as tenant:** too coarse for organizations that need shared
  billing, members and audit across several apps.
- **Global admin role that bypasses membership checks:** rejected; it turns one
  credential compromise into cross-tenant access and weakens the isolation
  tests the MVP requires.
- **Row-level security in PostgreSQL as the only boundary:** valuable as
  defense in depth later, but not a substitute for service authorization and
  not proposed for the M0 foundation.
