# ADR 0024: AGPL for the server, MIT for the SDK and its example

- **Status:** Accepted
- **Date:** 2026-12-23
- **Refines:** ADR 0023 (the Rust SDK on crates.io)

## Context

Shipmap is meant for other developers first. The repository and the Docker
images are public, but only the SDK crates had a license: everyone could read
the server and pull its images, and nobody had permission to use them.

A hosted Shipmap stays possible (HANDOVER §17), so the license should not let
somebody else sell a closed, improved version of the server.

## Decision

- **Everything not named below is under AGPL-3.0-only:** API, worker,
  dashboard, shared packages, CLI and deployment files. The text is in
  `LICENSE` at the root and in both Docker images.
- **`shipmap-sdk` and `shipmap-updater` stay under MIT.** They become part of
  other people's applications, which must be free to have any license.
- **`examples/demo-app` is under MIT too:** an example exists to be copied from.
- **Version 3 only, not "or later":** terms that do not exist yet are not
  accepted in advance. The copyright holder can still change this.

## Consequences

- Anyone may run Shipmap for themselves or for customers. Whoever changes it and
  lets others use it over a network has to offer them that source.
- Some companies do not allow AGPL software. Accepted: they can still embed the
  SDK, and a second, commercial license can be offered to them.
- The CLI may use the MIT crates; the crates and the example must never take
  code from the AGPL parts.
- Offering another license later needs the consent of everyone who owns part
  of the code. That is one person today. Decide on contributor terms before
  accepting the first outside contribution.
- New dependencies of the server, dashboard and CLI must be compatible with
  AGPL-3.0. The current ones are: MIT, ISC, BSD, Apache-2.0, Unicode, OFL
  (fonts) and similar.

## Alternatives considered

- **MIT for everything:** the simplest for users, but it allows a closed hosted
  copy and cannot be taken back for versions already released.
- **A source-available license** (for example BSL): protects a hosted offer
  more, but is not open source, which matters to the developers Shipmap is for.
