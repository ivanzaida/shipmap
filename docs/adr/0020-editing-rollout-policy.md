# ADR 0020: Editing a staged rollout's plan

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
rewriting what already happened. The dashboard design (Channels, "Edit plan")
edits the stages from the current one on and the gate fields.

## Decision

### What may change

The callers who may start a rollout (`releases.publish`: owners, admins,
publishers and CI keys with that scope) may change the plan of a
**scheduled, running or paused** staged rollout with
`PATCH /v1/rollouts/:id/policy`. The body carries the stages from the current
stage on, the health gates (omitted removes them), an optional reason, and
the `expectedPolicyVersion` and `expectedStage` the editor loaded. The pure
domain function `checkPolicyEdit` decides, against the row read under the
locks:

- Stages before the current stage are history: the server keeps them from the
  stored policy; they are not part of the body.
- Once the rollout runs (running or paused), the current stage's share is
  live and fixed (`current_share_fixed`). Its minimum duration may be
  shortened or extended; it is still measured from when the stage was entered
  (`stageEnteredAt` does not move). A dwell that has already passed makes the
  stage due at the scheduler's next check, which evaluates it under the new
  gates.
- A scheduled rollout has exposed nothing yet, so every stage may change; it
  keeps its start time.
- Later stages and the gates may change within the policy rules: at most 20
  stages counting the passed ones, shares rising (`below_current_share` for
  the first stage after a live one, `not_rising` otherwise), the last at 100%
  (`last_not_full`), durations up to 90 days, valid gate values. Every problem
  is reported at once as a 400 `validation_failed` whose details carry
  `path` (`stages.1.targetBps`, `healthGates.windowSeconds`), `code` and
  `message`, so the editor can mark each field.
- An identical plan is refused (409 `policy_unchanged`), so the history holds
  only real edits.
- Finished rollouts (`rollout_not_active`) and fixed-percentage rollouts
  (`rollout_not_automatic`; they keep using advance) cannot be edited.

An edit never moves the rollout: status, stage and share stay, and a paused
rollout stays paused. A running rollout's `nextEvaluationAt` becomes the end
of the current stage's new dwell; the scheduler applies the rules at that
check. A paused rollout is re-timed on resume as before.

### Concurrency

- **Two editors:** every rollout exposes `policyVersion` (1 at start); a
  successful edit adds exactly one. A request whose `expectedPolicyVersion`
  differs is 409 `rollout_changed` (details: status, `policyVersion`,
  `currentStage`), never a silent overwrite.
- **The scheduler:** because the body starts at the current stage, a stage
  change since the editor loaded the rollout makes the body ambiguous, so a
  different `expectedStage` is also `rollout_changed`. The edit locks in the
  same order as `runDueRollouts`, channel → release (`FOR SHARE`) → rollout.
  A tick that finds the channel locked skips it (`SKIP LOCKED`) and applies
  the new plan next time; an edit that arrives while a tick holds the channel
  waits and is then judged against the stage the tick left.

### Database guard

`shipmap_rollouts_guard()` (migration
`EditableRolloutPolicyAndAuditApplication1798100000000`) still refuses every
policy change except one that, in a single update, actually changes the
policy, bumps `policy_version` by exactly one on a scheduled, running or
paused rollout with a policy, keeps status, stage, percentage and
`stage_entered_at`, keeps the stages before the current one identical
(`jsonb` equality) and, unless the rollout is scheduled, keeps the current
stage's share. A bug in the API therefore cannot rewrite history either.

### History and audit; no events

Each edit is a rollout decision `edited` by its actor (stage and share
unchanged, the new `policyVersion`, the optional `reason`, and `before` /
`after` with version and policy in the details) and an audit entry
`rollout.policy_changed` with the same `before` and `after`. Decisions expose
the `policyVersion` they were taken under, so a stage advance can be read
against the plan that defined it.

No webhook event and no alert: an edit is a deliberate act that changes
nothing about who is offered the release. What follows from it (a stage
advance, a pause by the new gates, completion) is decided by the scheduler
and produces the usual events and alerts.

## Consequences

- Operators keep the cohort, health history and decision history of a rollout
  while changing its plan.
- Editors must send back the version and stage they loaded and reload on 409.
- The current share of a started rollout cannot be changed by an edit; a
  manual advance (with its recorded reason for staged rollouts) is still the
  way to raise it now.
