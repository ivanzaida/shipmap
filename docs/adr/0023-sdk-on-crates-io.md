# ADR 0023: The Rust SDK on crates.io

- **Status:** Accepted
- **Date:** 2026-12-23
- **Refines:** ADR 0010 (client trust and local state)

## Context

A desktop application embeds `shipmap-sdk`. Until now it could do so only with a
path or git dependency on this repository, which an application that is itself
published cannot have, and which gives no version to pin or audit. The
repository had no license, so nobody else was allowed to embed it at all.

## Decision

- **`shipmap-sdk` and `shipmap-updater` are published to crates.io.** The SDK
  depends on the updater, so both have to be. `shipmap-cli` is not: it is
  a release tool, built from a tag.
- **Both are under the MIT license**, each with its own `LICENSE`. The rest of
  the repository (server, dashboard, CLI) stays without a license: all rights
  reserved.
- **They have the version of the Shipmap release** and are published by its
  tag, after every check has passed. The SDK takes exactly its own version of
  the updater (`=x.y.z`): the two are tested only together, and a forgotten
  version bump fails the build instead of the release.
- **The tag's version must be the crates' version**; `scripts/publish-crates.sh`
  refuses anything else, because a published version can be yanked but never
  replaced. Every CI run packages both crates, so what crates.io would refuse
  shows before a tag does.

## Consequences

- What the two crates export is now an interface others build on. While the
  version is `0.x`, a breaking change needs a new minor version, as Cargo
  reads versions.
- A release that changes only the server publishes the crates again with
  nothing new in them. Accepted: one version says which SDK was tested with
  which server.
- CI needs the repository secret `CARGO_REGISTRY_TOKEN`, scoped to `shipmap-*`.
  Once the crates exist, crates.io's trusted publishing can replace it.
- The crates' unit tests read `docs/test-vectors/`, which is outside the
  packages: they run in this repository, not from a downloaded crate.
