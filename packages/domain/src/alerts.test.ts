import { describe, expect, it } from 'vitest';
import {
  apiKeyExpiryEmail,
  formatDuration,
  formatPercent,
  releaseAlertEmail,
  rolloutAlertEmail,
  testEmail,
  webhookFailingEmail,
  type AlertScope,
} from './alert-templates';
import {
  ALERT_KINDS,
  alertDefault,
  alertForEvent,
  apiKeyExpiryDue,
  isAlertAvailable,
  isAlertEnabled,
  WITHDRAWN_REASON,
} from './alerts';
import { ROLES } from './authorization';

const day = 86_400_000;

describe('alert rules', () => {
  it('starts owners and admins on pauses and operations alerts only', () => {
    for (const role of ['owner', 'admin'] as const) {
      expect(ALERT_KINDS.filter((kind) => alertDefault(role, kind))).toEqual([
        'rollout.paused',
        'api_key.expiring',
        'webhook.failing',
      ]);
    }
    for (const role of ['publisher', 'analyst', 'viewer'] as const) {
      expect(ALERT_KINDS.some((kind) => alertDefault(role, kind))).toBe(false);
    }
  });

  it('offers operations alerts only to roles that manage credentials', () => {
    for (const role of ROLES) {
      const manages = role === 'owner' || role === 'admin';
      expect(isAlertAvailable(role, 'api_key.expiring')).toBe(manages);
      expect(isAlertAvailable(role, 'webhook.failing')).toBe(manages);
      expect(isAlertAvailable(role, 'rollout.paused')).toBe(true);
    }
  });

  it('uses a saved choice over the default, but never past the role', () => {
    expect(isAlertEnabled('viewer', 'rollout.completed', true)).toBe(true);
    expect(isAlertEnabled('owner', 'rollout.paused', false)).toBe(false);
    expect(isAlertEnabled('owner', 'rollout.paused', null)).toBe(true);
    expect(isAlertEnabled('viewer', 'api_key.expiring', true)).toBe(false);
  });

  it('maps outbox events to alerts without double-reporting release changes', () => {
    expect(alertForEvent('rollout.paused', 'failure_threshold_exceeded')).toBe('rollout.paused');
    expect(alertForEvent('rollout.scheduled', null)).toBe('rollout.started');
    expect(alertForEvent('rollout.cancelled', null)).toBe('rollout.stopped');
    expect(alertForEvent('rollout.cancelled', WITHDRAWN_REASON)).toBeNull();
    // A policy edit is a deliberate act by an owner or admin, not an alert (ADR 0020).
    expect(alertForEvent('rollout.policy_edited', null)).toBeNull();
    expect(alertForEvent('rollout.revoked', 'bad build')).toBeNull();
    expect(alertForEvent('rollout.advanced', null)).toBeNull();
    expect(alertForEvent('rollout.resumed', null)).toBeNull();
    expect(alertForEvent('release.withdrawn', null)).toBe('release.revoked');
    expect(alertForEvent('webhook.ping', null)).toBeNull();
  });

  it('warns about an API key 7 days ahead, then once when it expires', () => {
    const now = new Date('2026-12-17T10:00:00Z');
    const at = (offset: number) => new Date(now.getTime() + offset);
    expect(apiKeyExpiryDue(at(8 * day), 0, now)).toBeNull();
    expect(apiKeyExpiryDue(at(7 * day), 0, now)).toBe(1);
    expect(apiKeyExpiryDue(at(2 * day), 1, now)).toBeNull();
    expect(apiKeyExpiryDue(at(-1000), 1, now)).toBe(2);
    expect(apiKeyExpiryDue(at(-1000), 0, now)).toBe(2);
    expect(apiKeyExpiryDue(at(-1000), 2, now)).toBeNull();
    expect(apiKeyExpiryDue(at(-2 * day), 0, now)).toBeNull();
  });
});

const scope: AlertScope = {
  publicUrl: 'https://shipmap.example.test',
  organization: { slug: 'demo-org', name: 'Demo <Org>' },
  application: { slug: 'desk-app', name: 'Desk App' },
};

describe('alert emails', () => {
  it('formats shares and durations', () => {
    expect(formatPercent(2000)).toBe('20%');
    expect(formatPercent(620)).toBe('6.2%');
    expect(formatPercent(5)).toBe('0.05%');
    expect(formatDuration(3 * day + 10 * 60_000)).toBe('3 days, 10 minutes');
    expect(formatDuration(30_000)).toBe('less than a minute');
  });

  const rollout = {
    ...scope,
    channel: { slug: 'stable', name: 'Stable' },
    version: '2.4.1',
    occurredAt: new Date('2026-12-17T14:32:00Z'),
    percentageBps: 2000,
    stage: { index: 1, count: 4 },
    reason: 'failure_threshold_exceeded',
    details: {
      failureRateBps: 620,
      maxFailureRateBps: 500,
      failedAttempts: 31,
      terminalAttempts: 500,
    },
    startedAt: new Date('2026-12-14T09:00:00Z'),
    scheduledFor: null,
  };

  it('explains a health-gate pause with its numbers and links to the channel', () => {
    const email = rolloutAlertEmail({ ...rollout, event: 'paused', actor: { kind: 'scheduler' } });
    expect(email.kind).toBe('alert');
    expect(email.subject).toBe(
      '[Desk App] Rollout of 2.4.1 on stable paused: 6.2% of updates failed',
    );
    expect(email.text).toContain('Failed updates: 6.2% · 31 of 500 finished attempts');
    expect(email.text).toContain('Gate allows: up to 5%');
    expect(email.text).toContain('Reached: 20% · stage 2 of 4');
    expect(email.text).toContain('https://shipmap.example.test/demo-org/desk-app/channels/stable');
    expect(email.text).toContain(
      'Turn it off: https://shipmap.example.test/demo-org/desk-app/settings/notifications',
    );
    expect(email.html).toContain('Demo &lt;Org&gt;');
    expect(email.html).not.toContain('Demo <Org>');
  });

  it('names the incoming webhook that paused a rollout and nothing about crashes', () => {
    const email = rolloutAlertEmail({
      ...rollout,
      event: 'paused',
      reason: 'Sentry spike',
      details: {},
      actor: { kind: 'incoming_webhook', name: 'Sentry production' },
    });
    expect(email.subject).toBe('[Desk App] Rollout of 2.4.1 on stable paused by Sentry production');
    expect(email.text).toContain('Rollout paused by a crash tool');
    expect(email.text).toContain('Shipmap never receives crash data');
  });

  it('reports a completed rollout with how long it took', () => {
    const email = rolloutAlertEmail({
      ...rollout,
      event: 'completed',
      occurredAt: new Date('2026-12-17T09:10:00Z'),
      actor: { kind: 'scheduler' },
    });
    expect(email.subject).toBe('[Desk App] 2.4.1 reached everyone on stable');
    expect(email.text).toContain('Took: 3 days, 10 minutes');
  });

  it('lists the rollouts a revoked release stopped and its reason', () => {
    const email = releaseAlertEmail({
      ...scope,
      event: 'revoked',
      releaseId: '7b1d4a52-0000-4000-8000-000000000001',
      version: '2.4.0',
      occurredAt: new Date('2026-12-17T11:20:00Z'),
      actor: { kind: 'user', name: 'Maria Shevchenko' },
      reason: 'Crashes on start',
      channel: null,
      stoppedRollouts: [{ channel: 'beta', percentageBps: 4500 }],
    });
    expect(email.subject).toBe('[Desk App] Release 2.4.0 revoked');
    expect(email.text).toContain('Revoked by: Maria Shevchenko');
    expect(email.text).toContain('Reason: Crashes on start');
    expect(email.text).toContain('Rollouts: beta: revoked at 45%');
    expect(email.text).toContain(
      '/demo-org/desk-app/releases/7b1d4a52-0000-4000-8000-000000000001',
    );
  });

  it('never shows an API key secret and never a webhook path', () => {
    const key = apiKeyExpiryEmail({
      ...scope,
      name: 'CI publish',
      scopes: ['releases.write', 'releases.publish'],
      expiresAt: new Date('2026-12-24T10:00:00Z'),
      lastUsedAt: null,
      expired: false,
      now: new Date('2026-12-17T10:00:00Z'),
    });
    expect(key.subject).toBe('[Desk App] API key “CI publish” expires in 7 days');
    expect(key.text).toContain('Last used: never');
    expect(key.text).not.toMatch(/shm_/);

    const hook = webhookFailingEmail({
      ...scope,
      endpointName: null,
      origin: 'https://hooks.example.test',
      eventType: 'rollout.paused',
      lastAnswer: 'HTTP 503',
      failedAt: new Date('2026-12-17T12:04:00Z'),
    });
    expect(hook.subject).toBe(
      '[Desk App] Webhook “https://hooks.example.test” gave up on a delivery',
    );
    expect(hook.text).toContain('Address: https://hooks.example.test/… (path hidden)');
  });

  it('sends a test email without a turn-off line', () => {
    const email = testEmail({
      ...scope,
      email: 'oleh@example.test',
      requestedAt: new Date('2026-12-17T15:02:00Z'),
    });
    expect(email.kind).toBe('test');
    expect(email.text).not.toContain('Turn it off');
  });
});
