import { ReadyHealthSchema, type ReadyHealth } from '@shipmap/contracts';

export async function fetchReadiness(signal?: AbortSignal): Promise<ReadyHealth> {
  const response = await fetch('/readyz', {
    signal,
    cache: 'no-store',
    headers: { Accept: 'application/json' },
  });
  const payload: unknown = await response.json().catch(() => null);
  const parsed = ReadyHealthSchema.safeParse(payload);

  if (!parsed.success) {
    throw new Error(`Unexpected readiness response (HTTP ${response.status})`);
  }
  if (!response.ok && parsed.data.status === 'ok') {
    throw new Error(`Readiness endpoint returned HTTP ${response.status}`);
  }
  return parsed.data;
}
