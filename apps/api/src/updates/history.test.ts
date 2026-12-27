import { boundHistory, selectHistory } from './history';

it('keeps the newest 50 SemVer versions and one overflow entry from the same app', () => {
  const release = (n: number) => ({
    applicationId: 'app',
    version: `1.0.${n}`,
    notes: '',
    publishedAt: new Date(0),
  });
  const candidates = Array.from({ length: 105 }, (_, i) => release((i * 11) % 105));
  candidates.push({ ...release(99), applicationId: 'other' });
  const entries = selectHistory(candidates, '1.0.0', release(100));
  expect(entries).toHaveLength(51);
  const result = boundHistory({}, entries);
  expect(result.historyTruncated).toBe(true);
  expect(result.history.map((r) => r.version)).toEqual(
    Array.from({ length: 50 }, (_, i) => `1.0.${100 - i}`),
  );
  const exact = selectHistory(candidates, '1.0.50+build', release(100));
  expect(boundHistory({}, exact)).toEqual({ history: result.history, historyTruncated: false });
});

it('drops oldest entries first, counting escaped characters and UTF-8 bytes', () => {
  const notes = '界\u0001'.repeat(10000);
  const entries = Array.from({ length: 50 }, (_, i) => ({
    version: `1.0.${50 - i}`,
    notes,
    publishedAt: '2026-12-01T00:00:00Z',
  }));
  const offer = { notes };
  const result = boundHistory(offer, entries);
  expect(result.historyTruncated).toBe(true);
  expect(result.history).toEqual(entries.slice(0, 10));
  const size = Buffer.byteLength(JSON.stringify({ ...offer, ...result }));
  expect(size).toBeLessThanOrEqual(1024 * 1024);
});
