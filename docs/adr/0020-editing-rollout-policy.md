# ADR 0020: Editing a started rollout's policy

- **Status:** Accepted
- **Date:** 2026-12-18
- **Refines:** HANDOVER §8 (automatic rollouts), the M6 rule that a stored
  policy is immutable

## Context

An automatic rollout stores its policy (stages and health gates) when it
starts, and until now the database refused any change to it. When a stage
turned out too long or too short, or a gate too strict for real traffic, the
only way out was to cancel the rollout and start a new one. A new rollout gets
a new cohort salt, so the installations already updated are no longer "in"
it, its health history starts over, and the operator loses the decision
history in one place. Operators need to adjust the rest of a rollout without
rewriting what already happened.

## Decision

### What may change

Owners and admins (`applications.manage`, user sessions only; never a CI API
key) may replace the policy of a **running or paused** automatic rollout with
`PUT /v1/rollouts/:id/policy`. The pure domain function `checkPolicyEdit`
decides, against the row read under the locks:

- Stages before the current stage are history: they must be identical.
- The current stage keeps its target, because that percentage is already
  live. Its minimum duration may be shortened or extended; it is still
  measured from when the stage was entered (`stageEnteredAt` does not move).
  A dwell that has already passed makes the stage due at once, and the
  scheduler then evaluates it under the new gates.
- Later stages and the health gates may change freely, including adding or
  removing gates, within `validatePolicy` (at most 20 stages, strictly
  increasing targets, the last at 10000 bps). Percentages therefore stay
  monotonic, and the scheduler still advances one stage at a time.
- An identical policy is refused (`policy_unchanged`), so the history holds
  only real edits.
- Scheduled rollouts (`rollout_not_started`: cancel and schedule again, it has
  exposed nothing yet), finished ones (`rollout_not_active`: completed,
  cancelled, revoked) and fixed-percentage rollouts (`rollout_not_automatic`)
  cannot be edited.

A running rollout's `nextEvaluationAt` becomes the end of the current stage's
new dwell. A paused rollout stays unscheduled; resuming re-times the stage
under the new policy as before.

### Concurrency

- **Two editors:** every rollout exposes `policyVersion` (1 at start). The
  request names the version it edited (`expectedPolicyVersion`); a mismatch is
  409 `policy_version_conflict` with the current version, never a silent
  overwrite. A successful edit adds exactly one.
- **The scheduler:** the edit locks in the same order as `runDueRollouts`,
  channel → release (`FOR SHARE`) → rollout. A tick that finds the channel
  locked skips it (`SKIP LOCKED`) and evaluates the edited policy next time;
  an edit that arrives while a tick holds the channel waits and then judges
  the stage the tick left. Because the scheduler does not change
  `policyVersion`, an edit prepared at stage 1 still applies after the
  scheduler entered stage 2 if it only touches stage 3 and later; if it
  touches what is now the past or the live target it is refused with
  `passed_stage_changed` / `current_stage_target_changed` (409, with the
  current stage), and the editor reloads.

### Database guard

`shipmap_rollouts_guard()` (migration
`EditableRolloutPolicyAndAuditApplication1798100000000`) still refuses every
policy change except one that, in a single update, bumps `policy_version` by
exactly one on a running or paused rollout with a policy, keeps status, stage,
percentage and `stage_entered_at`, keeps the stages before the current one
identical (`jsonb` equality) and keeps the current stage's target. A bug in
the API therefore cannot rewrite history either.

### History, audit and events

Each edit is a rollout decision `policy_edited` by the user (stage and
percentage unchanged, the new `policyVersion`, the optional `reason`, and
`previousPolicyVersion`, `previousPolicy` and `policy` in the details), an
audit entry `rollout.policy_edited` with `before` and `after`, and an outbox
event `rollout.policy_edited` with the actor, so outbound webhooks can follow
the rollout's plan. Decisions now expose the `policyVersion` they were taken
under, so a stage advance can be read against the policy that defined it.

No new alert kind: an edit is a deliberate act by an owner or admin, not
something that happened to the rollout. The alerts that matter (a pause, a
completion, a stop) still follow from the scheduler's later decisions.

## Consequences

- Operators keep the cohort, health history and decision history of a rollout
  while changing its plan.
- Clients that mirror rollouts can see `policyVersion` and subscribe to
  `rollout.policy_edited`; existing subscribers are unaffected unless they
  opt in.
- The current stage's percentage cannot be changed by an edit; a manual
  advance (with its recorded reason) is still the way to raise it now.
- The dashboard needs an edit dialog (see `docs/implementation-status.md`).
