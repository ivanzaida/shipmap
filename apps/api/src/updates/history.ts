import { MAX_OFFER_HISTORY, type UpdateOffer } from '@shipmap/contracts';
import { compareVersions } from '@shipmap/domain';

export type HistoryEntry = UpdateOffer['history'][number];
type Release = { applicationId: string; version: string; notes: string; publishedAt: Date | null };

/** Keep the offer and at most one extra entry to detect truncation. */
export function selectHistory(approved: Release[], installed: string, offered: Release) {
  const newest = [offered];
  for (const release of approved) {
    if (
      release.applicationId !== offered.applicationId ||
      compareVersions(release.version, installed) <= 0 ||
      compareVersions(release.version, offered.version) >= 0
    ) {
      continue;
    }
    let low = 1;
    let high = newest.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      const entry = newest[mid];
      if (entry && compareVersions(entry.version, release.version) > 0) low = mid + 1;
      else high = mid;
    }
    if (low > MAX_OFFER_HISTORY) continue;
    newest.splice(low, 0, release);
    if (newest.length > MAX_OFFER_HISTORY + 1) newest.pop();
  }
  return newest.map(({ version, notes, publishedAt }) => {
    if (!publishedAt) throw new Error('Published release lacks publication time');
    return { version, notes, publishedAt: publishedAt.toISOString() };
  });
}

/** Count serialized UTF-8 bytes including the signed head, URL and repeated notes. */
export function boundHistory(offer: object, entries: HistoryEntry[]) {
  const history: HistoryEntry[] = [];
  const base = JSON.stringify({ ...offer, history, historyTruncated: false });
  let bytes = Buffer.byteLength(base);
  for (const entry of entries) {
    bytes += Buffer.byteLength(JSON.stringify(entry)) + (history.length ? 1 : 0);
    if (history.length === MAX_OFFER_HISTORY || bytes > 1024 * 1024) break;
    history.push(entry);
  }
  return { history, historyTruncated: history.length < entries.length };
}
