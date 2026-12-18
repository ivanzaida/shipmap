import { describe, expect, it } from 'vitest';
import { confirmsDeletion, evaluateChannelDeletion } from './deletion';

describe('deletion confirmation', () => {
  it('accepts only the exact slug', () => {
    expect(confirmsDeletion('desk', 'desk')).toBe(true);
    expect(confirmsDeletion('desk', 'Desk')).toBe(false);
    expect(confirmsDeletion('desk', ' desk')).toBe(false);
    expect(confirmsDeletion('desk', '')).toBe(false);
    expect(confirmsDeletion('desk', 'desk-app')).toBe(false);
  });
});

describe('channel deletion', () => {
  it('refuses the default channel', () => {
    expect(evaluateChannelDeletion({ isDefault: true, rolloutStatuses: [] })).toBe(
      'default_channel',
    );
  });

  it('refuses a channel whose rollout is scheduled, running or paused', () => {
    for (const status of ['scheduled', 'running', 'paused'] as const) {
      expect(
        evaluateChannelDeletion({ isDefault: false, rolloutStatuses: ['completed', status] }),
      ).toBe('active_rollout');
    }
  });

  it('allows a channel with only finished rollouts', () => {
    expect(
      evaluateChannelDeletion({
        isDefault: false,
        rolloutStatuses: ['completed', 'cancelled', 'revoked'],
      }),
    ).toBeNull();
    expect(evaluateChannelDeletion({ isDefault: false, rolloutStatuses: [] })).toBeNull();
  });
});
