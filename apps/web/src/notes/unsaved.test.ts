// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest';
import {
  dropUnsaved,
  dropUnsavedExceptOf,
  hasUnsaved,
  keepUnsaved,
  unsavedOf,
  type UnsavedNotes,
} from './unsaved';

const kept = (userId: string, releaseId: string, notes = 'text'): UnsavedNotes => ({
  userId,
  applicationId: 'app',
  releaseId,
  notes,
  baseSha256: 'a'.repeat(64),
  writtenAt: '2026-12-24T14:32:00.000Z',
});

beforeEach(() => sessionStorage.clear());

it('gives the text back to its author only', () => {
  keepUnsaved(kept('ann', 'r1'));
  expect(unsavedOf('ann', 'app')).toEqual([kept('ann', 'r1')]);
  expect(unsavedOf('bob', 'app')).toEqual([]);
  expect(unsavedOf('ann', 'other app')).toEqual([]);
});

it('forgets the text of others when someone signs in, and all of it on Sign out', () => {
  sessionStorage.setItem('shipmap.refreshToken', 'token');
  keepUnsaved(kept('ann', 'r1'));
  keepUnsaved(kept('bob', 'r2'));
  dropUnsavedExceptOf('bob');
  expect(unsavedOf('ann', 'app')).toEqual([]);
  expect(unsavedOf('bob', 'app')).toHaveLength(1);
  dropUnsavedExceptOf(null);
  expect(hasUnsaved()).toBe(false);
  expect(sessionStorage.getItem('shipmap.refreshToken')).toBe('token');
});

it('keeps newer text when an older one was saved', () => {
  keepUnsaved(kept('ann', 'r1', 'newer'));
  dropUnsaved('r1', 'older');
  expect(hasUnsaved()).toBe(true);
  dropUnsaved('r1', 'newer');
  expect(hasUnsaved()).toBe(false);
});

it('survives damaged entries and a full storage', () => {
  sessionStorage.setItem('shipmap.unsavedNotes.r1', '{"userId":');
  sessionStorage.setItem('shipmap.unsavedNotes.r2', '{"userId":"ann"}');
  expect(hasUnsaved()).toBe(false);
  expect(unsavedOf('ann', 'app')).toEqual([]);
  const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('full', 'QuotaExceededError');
  });
  expect(() => keepUnsaved(kept('ann', 'r3'))).not.toThrow();
  full.mockRestore();
});
