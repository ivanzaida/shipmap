# Shipmap threat model (initial)

This document records assets, trust boundaries and threats for the MVP. It is
expanded and updated as each milestone adds an attack surface. As of M1 the API
exposes health probes, password authentication and the tenant administration
routes; no artifact, release or client APIs exist yet.

## Assets

- Tenant metadata: organizations, memberships, applications, channels,
  releases, rollout policy and audit history.
- Credentials: human sessions and refresh tokens, CI API keys, installation
  credentials and signing-key public material.
- Artifacts and update manifests: integrity and authenticity of desktop builds.
- Update telemetry: installation identifiers, versions, update attempt outcomes
  and error codes. Product analytics, custom events and crash reporting are out
  of scope and are not collected.
- Availability of the API, worker, database, queue and object storage.

## Trust boundaries

- Internet/desktop client → API/client endpoints and CDN/object storage.
- Dashboard and CI/CLI → administrative API (membership/API-key authenticated).
- API/worker → PostgreSQL and Redis (private network).
- API → S3-compatible storage (private network, scoped credentials; clients
  receive short-lived presigned URLs).
- Publisher signing environment → Shipmap API (signature and public-key
  material cross this boundary; private keys never do).

## Threats and planned controls

| Threat                                | Primary controls                                                                                                                                               | Status                     |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| Cross-tenant data leakage             | Membership-scoped authorization before resource lookup result; tenant IDs on high-volume rows; isolation tests                                                 | M1: implemented and tested |
| Credential theft / replay             | Argon2id password hashes, short-lived access JWT, rotated hashed refresh tokens, hashed scoped API keys, rate limits                                           | M1: implemented and tested |
| Malicious or tampered artifacts       | Ed25519 manifest signature over SHA-256 digest and length; server-side finalize verification; client verification before install                               | M2/M4                      |
| Malicious storage/CDN                 | Signatures bind artifact digests, not URLs; pinned trust keys; TLS; never verify against storage responses alone                                               | M2/M4                      |
| Forged or replayed update reports     | Installation-authenticated reporting, attempt-id deduplication, strict built-in schemas, timestamp skew caps; update telemetry never drives security decisions | M3/M5                      |
| Replay / downgrade                    | Highest-installed-version persisted locally; reject older versions; signed version and monotonic release rules                                                 | M2/M4                      |
| Revoked-release race                  | Short-lived URLs, eligibility recheck before install, revocation stops new offers; documented offline residual risk                                            | M3/M4                      |
| Object replacement                    | Immutable object keys, digest-verified finalize, no overwrites of published versions                                                                           | M2                         |
| Malicious installer paths             | Defensive path handling, size bounds, symlink/race protections in updater; OS code signing                                                                     | M4                         |
| Denial of service                     | Request/batch limits, per-installation and per-app quotas/rate limits, bounded timeouts, connection pools                                                      | M1/M5                      |
| Queue/worker abuse and duplicate jobs | DB-authoritative state, idempotency keys, row locks, transactional outbox                                                                                      | M3/M6                      |

## M1 controls and residual risks

- Access tokens are HS256 JWTs signed with `JWT_ACCESS_SECRET`; anyone holding
  that secret can mint tokens for any user, but every token must also name a
  live, unrevoked session of an active user, which is checked per request.
  Rotate the secret (invalidating all access tokens) if it leaks.
- A stolen refresh token can be used once before the legitimate client's next
  refresh detects reuse and revokes the session; a stolen access token remains
  valid until expiry (default 15 minutes) unless its session is revoked.
- Login rate limiting is per account and per client IP in Redis. Behind a
  reverse proxy, the API must be configured to see real client IPs before the
  per-IP limit is meaningful; without Redis, login fails closed.
- Activation tokens and API-key secrets are returned once in API responses;
  delivering activation tokens to users is an out-of-band operator task.
- Adding a member by email reveals to org admins whether that email already has
  an account on the instance.
- Bootstrap is disabled by a database row, not a configuration flag; restoring
  a database backup taken before bootstrap would re-enable it.

## Residual risks (known from the handover)

- Revocation cannot uninstall an update, invalidate cached artifacts or stop
  already-issued short-lived URLs immediately.
- Offline installations cannot be recalled; recovery defaults to a
  higher-version signed build.
- Telemetry-based rollout gates are operational signals and can be abused by a
  determined client; they are not security controls.
- Local development uses a local S3-compatible RustFS instance and loopback
  HTTP allowances; neither is a production configuration.
