import { isBlockedWebhookAddress } from '@shipmap/domain';

export interface WebhookTargetPolicy {
  allowPrivateTargets: boolean;
  allowInsecureHttp: boolean;
}

/**
 * Registration-time check of a webhook URL (ADR 0011). The worker repeats the
 * address check on every delivery against resolved DNS answers, so a name that
 * later points inside the network is still refused.
 */
export function webhookUrlProblem(raw: string, policy: WebhookTargetPolicy): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'must be an absolute URL';
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && policy.allowInsecureHttp)) {
    return policy.allowInsecureHttp ? 'must use http or https' : 'must use https';
  }
  if (url.username || url.password) {
    return 'must not contain credentials';
  }
  if (url.hash) {
    return 'must not contain a fragment';
  }
  if (!policy.allowPrivateTargets) {
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const literal = /^[\d.]+$/.test(host) || host.includes(':');
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      (literal && isBlockedWebhookAddress(host))
    ) {
      return 'must not point to a loopback, private or link-local address';
    }
  }
  return null;
}
