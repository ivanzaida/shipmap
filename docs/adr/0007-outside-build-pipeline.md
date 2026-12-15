# ADR 0007: Shipmap stays outside the build pipeline and ingests ready artifacts

- **Status:** Accepted
- **Date:** 2026-12-15

## Context

Shipmap's job is to manage releases and updates, not to build desktop
applications. Teams already have build systems (for example GitHub Actions)
that compile their code, run tests, build the native installer and apply
platform code signing/notarization. The product owner clarified that Shipmap
must never participate in or interfere with that pipeline: an external system
produces an already-built artifact and hands it to Shipmap, which stores it and
works with it.

The handover already lists "does not compile third-party applications",
"native installer construction" and "remote code execution" as non-goals. This
ADR makes the boundary explicit because the handover also described a
CI-friendly CLI and an artifact upload/publish flow, which must remain a
post-build handoff rather than pipeline control.

## Decision

- Shipmap does not run builds, trigger CI jobs, generate installers, compile
  or package applications, sign platform binaries, notarize, or modify build
  outputs. It does not ship build-system plugins or configuration.
- External build tooling (GitHub Actions or any other system) builds and
  platform-signs the artifact. After the build it hands the finished artifact
  and release metadata to Shipmap through the release intake API: prepare a
  scoped upload, upload the bytes to storage, finalize (size/SHA-256
  verification), and publish after manifest validation.
- Shipmap accepts only artifacts that meet the handover's metadata contract
  (application, version, platform/arch/package type, digest, size, signature
  data) and verifies them before exposing an artifact for distribution. It does
  not interpret or transform the artifact's contents beyond integrity checks.
- The optional Rust CLI is a post-build release-operations client (upload,
  publish, rollout, status, revoke). An external pipeline may invoke it after
  the build, but Shipmap provides no build-system integration and the CLI does
  not build or modify artifacts. The dashboard may offer manual upload for
  operators.
- The update manifest signature is produced by publisher-controlled tooling
  (offline or in the external CI) before publish, per ADR 0004. Shipmap stores
  public keys and verifies signatures but never holds private keys.
- Promotion to channels, rollouts and distribution remain Shipmap operations.
  A failed or partial multi-target upload leaves the release in draft; no
  partial release is published unless explicitly allowed by target coverage
  rules.
- The repository's own CI (lint, tests, builds of Shipmap itself) is for
  developing Shipmap and is unrelated to customer application builds.

## Consequences

- Shipmap has no build endpoints, build runners, build logs or need for
  customer source code. Customer source never enters the Shipmap server.
- Artifact formats (MSI, DMG, AppImage and others) stay owned by the external
  pipeline and existing platform packaging; Shipmap only stores and validates
  them.
- Platform code signing/notarization remains the build pipeline's
  responsibility; Shipmap's manifest signature is an additional integrity
  layer, not a replacement.
- A handoff that fails validation leaves a draft and cannot be published;
  operators may retry the upload step safely.
- If a pipeline wants fewer steps, it can call the artifact-intake API from
  its own post-build job. This is a client of Shipmap, not Shipmap controlling
  the pipeline.

## Alternatives considered

- **Let Shipmap run builds or trigger CI:** rejected; it expands scope into a
  build service, requires source/toolchains and creates a new security and
  operational surface unrelated to release distribution.
- **Build-system plugins or hosted runners:** rejected for the same reason;
  external systems already own compilation, packaging and platform signing.
- **Server-side artifact modification (repacking, delta generation):** rejected
  for the MVP; artifacts are immutable inputs and delta patches are a non-goal.
