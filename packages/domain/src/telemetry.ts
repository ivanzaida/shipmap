/**
 * Update-attempt telemetry (HANDOVER §11, ADR 0006). Only these built-in
 * lifecycle states exist; there are no custom events or properties.
 * Telemetry is an operational signal and never a security decision.
 */

export const UPDATE_ATTEMPT_STATES = [
  'update.download.started',
  'update.download.completed',
  'update.verification.failed',
  'update.install.started',
  'update.install.succeeded',
  'update.install.failed',
] as const;
export type UpdateAttemptState = (typeof UPDATE_ATTEMPT_STATES)[number];

export type AttemptOutcome = 'succeeded' | 'failed';

/** Progress order; later states win regardless of arrival order. */
const STATE_RANK: Record<UpdateAttemptState, number> = {
  'update.download.started': 1,
  'update.download.completed': 2,
  'update.install.started': 3,
  'update.verification.failed': 4,
  'update.install.failed': 5,
  'update.install.succeeded': 5,
};

/** Terminal states end an attempt; the others are intermediate. */
export function terminalOutcome(state: UpdateAttemptState): AttemptOutcome | null {
  switch (state) {
    case 'update.install.succeeded':
      return 'succeeded';
    case 'update.install.failed':
    case 'update.verification.failed':
      return 'failed';
    default:
      return null;
  }
}

export function stateRank(state: UpdateAttemptState): number {
  return STATE_RANK[state];
}

export interface AttemptReport {
  state: UpdateAttemptState;
  occurredAt: Date;
  releaseId: string | null;
  rolloutId: string | null;
  errorCode: string | null;
  appVersion: string;
}

export interface AttemptProjection {
  lastState: UpdateAttemptState;
  outcome: AttemptOutcome | null;
  outcomeAt: Date | null;
  errorCode: string | null;
  releaseId: string | null;
  rolloutId: string | null;
  sourceVersion: string;
  firstOccurredAt: Date;
  lastOccurredAt: Date;
}

/**
 * Folds one report into an attempt's projection. The result does not depend
 * on duplicates or on the order reports arrive in, except that when an
 * attempt reports both a success and a failure, the earliest terminal report
 * by occurrence time wins (ties prefer failure), so each attempt counts
 * exactly once.
 */
export function mergeAttempt(
  current: AttemptProjection | null,
  report: AttemptReport,
): AttemptProjection {
  const outcome = terminalOutcome(report.state);
  if (!current) {
    return {
      lastState: report.state,
      outcome,
      outcomeAt: outcome ? report.occurredAt : null,
      errorCode: outcome === 'failed' ? report.errorCode : null,
      releaseId: report.releaseId,
      rolloutId: report.rolloutId,
      sourceVersion: report.appVersion,
      firstOccurredAt: report.occurredAt,
      lastOccurredAt: report.occurredAt,
    };
  }

  let nextOutcome = current.outcome;
  let outcomeAt = current.outcomeAt;
  let errorCode = current.errorCode;
  if (outcome) {
    const earlier =
      !current.outcomeAt ||
      report.occurredAt.getTime() < current.outcomeAt.getTime() ||
      (report.occurredAt.getTime() === current.outcomeAt.getTime() &&
        outcome === 'failed' &&
        current.outcome === 'succeeded');
    if (earlier) {
      nextOutcome = outcome;
      outcomeAt = report.occurredAt;
      errorCode = outcome === 'failed' ? report.errorCode : null;
    }
  }

  // Highest progress wins; between equally ranked terminal states the one
  // matching the winning outcome is kept, so the result is order-independent.
  let lastState = current.lastState;
  const rankDelta = stateRank(report.state) - stateRank(current.lastState);
  if (rankDelta > 0) {
    lastState = report.state;
  } else if (rankDelta === 0 && outcome && terminalOutcome(current.lastState)) {
    lastState = nextOutcome === outcome ? report.state : current.lastState;
  }

  const earliest = report.occurredAt.getTime() < current.firstOccurredAt.getTime();
  return {
    lastState,
    outcome: nextOutcome,
    outcomeAt,
    errorCode,
    releaseId: current.releaseId ?? report.releaseId,
    rolloutId: current.rolloutId ?? report.rolloutId,
    // The version the attempt started from is the earliest report's.
    sourceVersion: earliest ? report.appVersion : current.sourceVersion,
    firstOccurredAt: earliest ? report.occurredAt : current.firstOccurredAt,
    lastOccurredAt:
      report.occurredAt.getTime() > current.lastOccurredAt.getTime()
        ? report.occurredAt
        : current.lastOccurredAt,
  };
}

export const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
export const MAX_REPORT_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Client clocks are untrusted: future timestamps beyond the allowed skew are
 * clamped to the receive time, and reports older than the maximum age are
 * rejected.
 */
export function normalizeOccurredAt(occurredAt: Date, receivedAt: Date): Date | null {
  if (occurredAt.getTime() < receivedAt.getTime() - MAX_REPORT_AGE_MS) {
    return null;
  }
  if (occurredAt.getTime() > receivedAt.getTime() + MAX_FUTURE_SKEW_MS) {
    return receivedAt;
  }
  return occurredAt;
}

/** Rate in basis points with its denominator; null when there is no data. */
export function rateBps(numerator: number, denominator: number): number | null {
  if (denominator <= 0) {
    return null;
  }
  return Math.round((numerator * 10000) / denominator);
}
