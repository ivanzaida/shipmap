import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import type { WebhookRequest, WebhookSender } from '@shipmap/database';
import { isBlockedWebhookAddress } from '@shipmap/domain';

export interface WebhookSenderPolicy {
  allowPrivateTargets: boolean;
  allowInsecureHttp: boolean;
  timeoutMs?: number;
}

type LookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

function blockedError(): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error('webhook target address is not allowed');
  error.code = 'EBLOCKED';
  return error;
}

/**
 * DNS lookup that refuses loopback, private and link-local answers, so a
 * hostname that resolves inside the network is never connected to, whatever it
 * resolved to at registration (ADR 0011).
 */
export function guardedLookup(allowPrivateTargets: boolean) {
  return (hostname: string, options: LookupOptions, callback: LookupCallback): void => {
    dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) {
        callback(error, options.all ? [] : '');
        return;
      }
      if (addresses.length === 0) {
        const empty: NodeJS.ErrnoException = new Error('no addresses');
        empty.code = 'ENOTFOUND';
        callback(empty, options.all ? [] : '');
        return;
      }
      if (
        !allowPrivateTargets &&
        addresses.some((entry) => isBlockedWebhookAddress(entry.address))
      ) {
        callback(blockedError(), options.all ? [] : '');
        return;
      }
      const [first] = addresses;
      if (options.all || !first) {
        callback(null, addresses);
      } else {
        callback(null, first.address, first.family);
      }
    });
  };
}

/**
 * Sends one webhook POST: https only (unless configured), no redirects, a
 * hard timeout, and errors reduced to a code so nothing sensitive (like a
 * tokenized URL) reaches logs or the delivery record.
 */
export function createWebhookSender(policy: WebhookSenderPolicy): WebhookSender {
  const timeoutMs = policy.timeoutMs ?? 10_000;
  return (request: WebhookRequest) =>
    new Promise((resolve) => {
      let url: URL;
      try {
        url = new URL(request.url);
      } catch {
        resolve({ error: 'invalid_url' });
        return;
      }
      const secure = url.protocol === 'https:';
      if (!secure && !(url.protocol === 'http:' && policy.allowInsecureHttp)) {
        resolve({ error: 'scheme_not_allowed' });
        return;
      }
      const host = url.hostname.replace(/^\[|\]$/g, '');
      if (isIP(host) !== 0 && !policy.allowPrivateTargets && isBlockedWebhookAddress(host)) {
        resolve({ error: 'EBLOCKED' });
        return;
      }
      const transport = secure ? https : http;
      const req = transport.request(
        url,
        {
          method: 'POST',
          headers: { ...request.headers, 'content-length': Buffer.byteLength(request.body) },
          lookup: guardedLookup(policy.allowPrivateTargets),
        },
        (response) => {
          response.resume();
          resolve({ status: response.statusCode ?? 0 });
        },
      );
      req.setTimeout(timeoutMs, () =>
        req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })),
      );
      req.on('error', (error: NodeJS.ErrnoException) => {
        resolve({ error: typeof error.code === 'string' ? error.code : 'request_failed' });
      });
      req.end(request.body);
    });
}
