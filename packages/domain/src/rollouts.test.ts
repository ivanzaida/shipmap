import { describe, expect, it } from 'vitest';
import {
  checkAdvance,
  checkCancel,
  checkPause,
  checkResume,
  checkStartPercentage,
  completesRollout,
  isActiveRollout,
} from './rollouts';

describe('rollout state machine', () => {
  it('pauses only running and resumes only paused rollouts', () => {
    expect(checkPause('running')).toBeNull();
    expect(checkPause('paused')).toBe('rollout_not_running');
    expect(checkResume('paused')).toBeNull();
    expect(checkResume('running')).toBe('rollout_not_paused');
  });

  it('cancels only active rollouts; terminal states stay terminal', () => {
    expect(checkCancel('running')).toBeNull();
    expect(checkCancel('paused')).toBeNull();
    expect(checkCancel('scheduled')).toBeNull();
    for (const status of ['completed', 'cancelled', 'revoked'] as const) {
      expect(checkCancel(status)).toBe('rollout_not_active');
      expect(checkPause(status)).toBe('rollout_not_running');
      expect(checkResume(status)).toBe('rollout_not_paused');
      expect(isActiveRollout(status)).toBe(false);
    }
  });

  it('advances running rollouts strictly upwards within range', () => {
    expect(checkAdvance('running', 500, 1500)).toBeNull();
    expect(checkAdvance('running', 500, 500)).toBe('percentage_not_increasing');
    expect(checkAdvance('running', 500, 100)).toBe('percentage_not_increasing');
    expect(checkAdvance('running', 500, 10001)).toBe('percentage_out_of_range');
    expect(checkAdvance('paused', 500, 1500)).toBe('rollout_not_running');
  });

  it('validates start percentages and completes at 10000', () => {
    expect(checkStartPercentage(0)).toBeNull();
    expect(checkStartPercentage(10000)).toBeNull();
    expect(checkStartPercentage(-1)).toBe('percentage_out_of_range');
    expect(completesRollout(10000)).toBe(true);
    expect(completesRollout(9999)).toBe(false);
  });
});
