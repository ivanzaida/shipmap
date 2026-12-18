import { describe, expect, it } from 'vitest';
import {
  WEBHOOK_EVENT_TYPES,
  WEBHOOK_MAX_ATTEMPTS,
  eventTypeForDecision,
  isBlockedWebhookAddress,
  nextWebhookAttemptAt,
  bodySignature,
  signWebhookPayload,
  verifyBodySignature,
  verifyWebhookSignature,
} from './webhooks';

describe('eventTypeForDecision', () => {
  it('maps every decision except held to a subscribable event', () => {
    expect(eventTypeForDecision('started', 'running')).toBe('rollout.started');
    expect(eventTypeForDecision('started', 'scheduled')).toBe('rollout.scheduled');
    expect(eventTypeForDecision('stage_advanced', 'running')).toBe('rollout.advanced');
    expect(eventTypeForDecision('manual_advance', 'running')).toBe('rollout.advanced');
    expect(eventTypeForDecision('completed', 'completed')).toBe('rollout.completed');
    expect(eventTypeForDecision('paused', 'paused')).toBe('rollout.paused');
    expect(eventTypeForDecision('resumed', 'running')).toBe('rollout.resumed');
    expect(eventTypeForDecision('cancelled', 'cancelled')).toBe('rollout.cancelled');
    expect(eventTypeForDecision('revoked', 'revoked')).toBe('rollout.revoked');
    expect(eventTypeForDecision('policy_edited', 'running')).toBe('rollout.policy_edited');
    expect(eventTypeForDecision('held', 'running')).toBeNull();
    for (const decision of [
      'started',
      'stage_advanced',
      'completed',
      'paused',
      'resumed',
      'manual_advance',
      'cancelled',
      'revoked',
      'policy_edited',
    ] as const) {
      expect(WEBHOOK_EVENT_TYPES).toContain(eventTypeForDecision(decision, 'running'));
    }
  });
});

describe('nextWebhookAttemptAt', () => {
  const failedAt = new Date('2026-12-16T12:00:00Z');

  it('backs off and gives up after the last attempt', () => {
    expect(nextWebhookAttemptAt(1, failedAt)?.toISOString()).toBe('2026-12-16T12:00:30.000Z');
    expect(nextWebhookAttemptAt(2, failedAt)?.toISOString()).toBe('2026-12-16T12:02:00.000Z');
    expect(nextWebhookAttemptAt(WEBHOOK_MAX_ATTEMPTS - 1, failedAt)).not.toBeNull();
    expect(nextWebhookAttemptAt(WEBHOOK_MAX_ATTEMPTS, failedAt)).toBeNull();
    expect(nextWebhookAttemptAt(WEBHOOK_MAX_ATTEMPTS + 3, failedAt)).toBeNull();
  });

  it('spreads all attempts over roughly a day', () => {
    let at = failedAt;
    for (let attempt = 1; attempt < WEBHOOK_MAX_ATTEMPTS; attempt += 1) {
      at = nextWebhookAttemptAt(attempt, at) ?? at;
    }
    const hours = (at.getTime() - failedAt.getTime()) / 3_600_000;
    // Every delay is used: 30 s + 2 min + 10 min + 30 min + 1 h + 2 h + 6 h + 12 h.
    expect(WEBHOOK_MAX_ATTEMPTS).toBe(9);
    expect(hours).toBeCloseTo(21.71, 1);
  });

  it('rejects nonsense attempt counts', () => {
    for (const bad of [0, -1, 1.5]) {
      expect(() => nextWebhookAttemptAt(bad, failedAt)).toThrow(RangeError);
    }
  });
});

describe('webhook signatures', () => {
  const now = new Date('2026-12-16T12:00:00Z');
  const t = Math.floor(now.getTime() / 1000);
  const body = '{"type":"release.published"}';

  it('matches an independently computed HMAC-SHA256 vector', () => {
    // python: hmac.new(b'whsec_test', b'1765886400.{"type":"release.published"}', sha256)
    expect(signWebhookPayload('whsec_test', 1765886400, body)).toBe(
      't=1765886400,v1=f2c8b2ebf54b0135aaed0a8a5da9f8c76a9d9e4471083fcfbfe50a6925229d78',
    );
  });

  it('verifies only the right secret, body and a fresh timestamp', () => {
    const header = signWebhookPayload('whsec_test', t, body);
    expect(verifyWebhookSignature('whsec_test', header, body, now)).toBe(true);
    expect(verifyWebhookSignature('whsec_other', header, body, now)).toBe(false);
    expect(verifyWebhookSignature('whsec_test', header, `${body} `, now)).toBe(false);
    expect(
      verifyWebhookSignature('whsec_test', header, body, new Date(now.getTime() + 301_000)),
    ).toBe(false);
    expect(verifyWebhookSignature('whsec_test', 't=abc,v1=00', body, now)).toBe(false);
    expect(verifyWebhookSignature('whsec_test', 'garbage', body, now)).toBe(false);
  });
});

describe('isBlockedWebhookAddress', () => {
  it('blocks loopback, private, link-local, CGNAT, unique-local and metadata addresses', () => {
    for (const address of [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.10',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '::1',
      '::',
      'fd00::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.1',
      '::ffff:7f00:1',
      '::ffff:a9fe:a9fe',
      'not-an-ip',
    ]) {
      expect(isBlockedWebhookAddress(address)).toBe(true);
    }
  });

  it('allows public addresses', () => {
    for (const address of [
      '8.8.8.8',
      '172.32.0.1',
      '1.1.1.1',
      '2606:4700::1111',
      '::ffff:8.8.8.8',
      '::ffff:808:808',
    ]) {
      expect(isBlockedWebhookAddress(address)).toBe(false);
    }
  });
});

describe('incoming body signatures', () => {
  const body = Buffer.from('{"action":"triggered","data":{}}');

  it('matches an independently computed vector', () => {
    // python: hmac.new(b'sentry-client-secret', body, sha256).hexdigest()
    expect(bodySignature('sentry-client-secret', body)).toBe(
      'e0ff50d0821698509f0992c0b1d513a6b0cd7b810e81d8402cc288ac620a53dd',
    );
  });

  it('accepts only the right secret and the exact body', () => {
    const header = bodySignature('sentry-client-secret', body);
    expect(verifyBodySignature('sentry-client-secret', body, header)).toBe(true);
    expect(verifyBodySignature('sentry-client-secret', body, header.toUpperCase())).toBe(true);
    expect(verifyBodySignature('other-secret', body, header)).toBe(false);
    expect(
      verifyBodySignature('sentry-client-secret', Buffer.from(`${body.toString()} `), header),
    ).toBe(false);
    for (const bad of [undefined, '', 'abc', 'z'.repeat(64)]) {
      expect(verifyBodySignature('sentry-client-secret', body, bad)).toBe(false);
    }
  });
});
