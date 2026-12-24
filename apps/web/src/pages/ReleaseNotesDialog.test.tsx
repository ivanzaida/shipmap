// @vitest-environment jsdom
import type { Release } from '@shipmap/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/toast';
import { hasUnsaved, keepUnsaved, unsavedOf, type UnsavedNotes } from '../notes/unsaved';
import ReleaseNotesDialog from './ReleaseNotesDialog';

// Loading the editor takes longer than the default second on a busy computer.
configure({ asyncUtilTimeout: 5_000 });
vi.setConfig({ testTimeout: 20_000 });

const APP = '6f1c2a3e-8b4d-4c5e-9f60-718293a4b5c6';
const USER = '2b1c2a3e-8b4d-4c5e-9f60-718293a4b5c6';
const TABLE = '| a |\n| - |\n| 1 |';
const BASE = 'a'.repeat(64);
const NEWER = 'b'.repeat(64);

/** A table keeps the dialog in Markdown mode, where text can be typed in jsdom. */
const release = (version: string, more: Partial<Release> = {}): Release => ({
  id:
    version === '1.0.0'
      ? '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d'
      : '1a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
  applicationId: APP,
  version,
  status: 'draft',
  notes: TABLE,
  notesSha256: BASE,
  createdAt: '2026-12-24T10:00:00.000Z',
  publishedAt: null,
  revokedAt: null,
  revokeReason: null,
  signedManifest: null,
  artifacts: [],
  ...more,
});

const answer = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** Answers to PATCH, given by the test when it wants to. */
let patches: {
  notes: string;
  expected: string;
  answer: (response: Response | Error) => void;
}[];
let client: QueryClient;
const close = vi.fn();

beforeEach(() => {
  patches = [];
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { notes: string; expectedNotesSha256: string };
    return new Promise<Response>((resolve, reject) => {
      patches.push({
        notes: body.notes,
        expected: body.expectedNotesSha256,
        answer: (result) => (result instanceof Error ? reject(result) : resolve(result)),
      });
    });
  });
});
afterEach(() => {
  cleanup();
  close.mockReset();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

const dialog = (shown: Release | null, canEdit = true, unsaved?: UnsavedNotes) => (
  <StrictMode>
    <QueryClientProvider client={client}>
      <ToastProvider>
        {shown && (
          <ReleaseNotesDialog
            key={shown.id}
            release={shown}
            unsaved={unsaved}
            userId={USER}
            canEdit={canEdit}
            onClose={close}
          />
        )}
      </ToastProvider>
    </QueryClientProvider>
  </StrictMode>
);
const area = () => screen.getByRole<HTMLTextAreaElement>('textbox');
const write = (text: string) => fireEvent.change(area(), { target: { value: text } });
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const escape = () => fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });

it('saves, closes and shows the new notes at once when it is opened again', async () => {
  client.setQueryData(['releases', APP], { items: [release('1.0.0')], nextCursor: null });
  render(dialog(release('1.0.0')));
  expect(button('Save notes').disabled).toBe(true);
  write(`${TABLE}\n\nmore`);
  press('Save notes');
  await waitFor(() => expect(patches).toHaveLength(1));
  expect(patches[0]?.notes).toBe(`${TABLE}\n\nmore`);
  patches[0]?.answer(answer(200, release('1.0.0', { notes: 'saved text' })));
  await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  const list = client.getQueryData<{ items: Release[] }>(['releases', APP]);
  expect(list?.items[0]?.notes).toBe('saved text');
  expect(screen.getByText('Notes of 1.0.0 saved')).toBeTruthy();
});

it('takes no text while it saves, because that text would be lost', async () => {
  render(dialog(release('1.0.0')));
  write('first');
  press('Save notes');
  await waitFor(() => expect(area().readOnly).toBe(true));
  expect(button('Saving…').disabled).toBe(true);
  patches[0]?.answer(new TypeError('Failed to fetch'));
  await screen.findByText(/were not saved: Failed to fetch/);
  expect(area().readOnly).toBe(false);
  expect(area().value).toBe('first');
  expect(close).not.toHaveBeenCalled();
});

it('does not close another dialog when an old save ends', async () => {
  const { rerender } = render(dialog(release('1.0.0')));
  write('first');
  press('Save notes');
  await waitFor(() => expect(patches).toHaveLength(1));
  press('Cancel');
  screen.getByText('Still saving. Close without knowing whether it worked?');
  press('Discard');
  expect(close).toHaveBeenCalledTimes(1);
  rerender(dialog(release('2.0.0')));
  write('of the second');
  patches[0]?.answer(answer(200, release('1.0.0', { notes: 'first' })));
  await screen.findByText('Notes of 1.0.0 saved');
  expect(close).toHaveBeenCalledTimes(1);
  expect(area().value).toBe('of the second');
});

it('asks before unsaved text is lost, and only then', () => {
  render(dialog(release('1.0.0')));
  escape();
  expect(close).toHaveBeenCalledTimes(1);
  write('text');
  escape();
  expect(close).toHaveBeenCalledTimes(1);
  screen.getByText('Discard your changes?');
  press('Keep editing');
  expect(area().value).toBe('text');
  const leaving = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(leaving);
  expect(leaving.defaultPrevented).toBe(true);
  press('Cancel');
  press('Discard');
  expect(close).toHaveBeenCalledTimes(2);
});

it('keeps the Markdown when the release was published meanwhile', async () => {
  render(dialog(release('1.0.0')));
  write('my **text**');
  press('Save notes');
  await waitFor(() => expect(patches).toHaveLength(1));
  patches[0]?.answer(answer(409, { code: 'release_not_draft', message: 'x', requestId: 'r' }));
  await screen.findByText(/was published meanwhile/);
  expect(area().value).toBe('my **text**');
  expect(area().readOnly).toBe(true);
  escape();
  screen.getByText('Close without your text?');
  press('Go back');
  expect(close).not.toHaveBeenCalled();
  // jsdom has no clipboard, like a dashboard that is served over HTTP.
  const copy = vi.fn(() => true);
  Object.assign(document, { execCommand: copy });
  press('Copy my text');
  await screen.findByText('Copied');
  expect(copy).toHaveBeenCalledWith('copy');
  press('Close');
  expect(close).toHaveBeenCalledTimes(1);
});

const theirs = (notes: string, notesSha256: string) =>
  answer(409, {
    code: 'notes_changed',
    message: 'The notes were changed meanwhile',
    requestId: 'r',
    details: { notes, notesSha256 },
  });
const mine = (more: Partial<UnsavedNotes> = {}): UnsavedNotes => ({
  userId: USER,
  applicationId: APP,
  releaseId: release('1.0.0').id,
  notes: 'kept text',
  baseSha256: BASE,
  writtenAt: new Date().toISOString(),
  ...more,
});

it('shows what someone else saved and replaces exactly that', async () => {
  render(dialog(release('1.0.0')));
  write('mine');
  press('Save notes');
  await waitFor(() => expect(patches).toHaveLength(1));
  expect(patches[0]?.expected).toBe(BASE);
  patches[0]?.answer(theirs('**theirs**', NEWER));
  await screen.findByText(/Someone else saved other notes/);
  expect(screen.getByText('theirs').tagName).toBe('STRONG');
  expect(screen.queryByText(/were not saved/)).toBeNull();
  expect(area().value).toBe('mine');
  expect(close).not.toHaveBeenCalled();

  // Changed once more: it asks again instead of overwriting.
  press('Replace with my text');
  await waitFor(() => expect(patches).toHaveLength(2));
  expect(patches[1]).toMatchObject({ notes: 'mine', expected: NEWER });
  patches[1]?.answer(theirs('', 'c'.repeat(64)));
  await screen.findByText('No notes');

  write('mine and theirs');
  press('Replace with my text');
  await waitFor(() => expect(patches).toHaveLength(3));
  expect(patches[2]).toMatchObject({ notes: 'mine and theirs', expected: 'c'.repeat(64) });
  patches[2]?.answer(answer(200, release('1.0.0', { notes: 'mine and theirs' })));
  await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  expect(hasUnsaved()).toBe(false);
});

it('asks before the own text gives way to the saved notes', async () => {
  render(dialog(release('1.0.0')));
  write('mine');
  press('Save notes');
  await waitFor(() => expect(patches).toHaveLength(1));
  patches[0]?.answer(theirs('theirs', NEWER));
  await screen.findByText(/Someone else saved other notes/);
  press('Keep the saved notes');
  expect(close).not.toHaveBeenCalled();
  screen.getByText('Discard your changes?');
  press('Discard');
  expect(close).toHaveBeenCalledTimes(1);
  expect(hasUnsaved()).toBe(false);
  expect(patches).toHaveLength(1);
});

it('keeps the text while the page goes away, and only then', async () => {
  const { unmount } = render(dialog(release('1.0.0')));
  expect(hasUnsaved()).toBe(false);
  write('text');
  // Back to what is saved: nothing to keep.
  write(TABLE);
  expect(hasUnsaved()).toBe(false);
  write('kept text');
  unmount();
  expect(unsavedOf(USER, APP)).toMatchObject([{ notes: 'kept text', baseSha256: BASE }]);
  expect(unsavedOf('someone else', APP)).toEqual([]);

  render(dialog(release('1.0.0'), true, unsavedOf(USER, APP)[0]));
  screen.getByText(/^This is your text from .+ It has not been saved yet\.$/);
  expect(document.querySelector('.ProseMirror')?.textContent).toBe('kept text');
  press('Cancel');
  screen.getByText('Discard your changes?');
  press('Discard');
  expect(hasUnsaved()).toBe(false);
});

it('keeps the text when a save fails', async () => {
  render(dialog(release('1.0.0')));
  write('text');
  press('Save notes');
  await waitFor(() => expect(patches).toHaveLength(1));
  patches[0]?.answer(new TypeError('Failed to fetch'));
  await screen.findByText(/were not saved/);
  expect(unsavedOf(USER, APP)).toMatchObject([{ notes: 'text' }]);
});

it('says at once that the notes were changed before the text came back', async () => {
  const changed = release('1.0.0', { notes: 'theirs', notesSha256: NEWER });
  render(dialog(changed, true, mine()));
  screen.getByText(/Someone else saved other notes/);
  screen.getByText('theirs');
  expect(screen.queryByText(/This is your text from/)).toBeNull();
  press('Replace with my text');
  await waitFor(() => expect(patches).toHaveLength(1));
  expect(patches[0]).toMatchObject({ notes: 'kept text', expected: NEWER });
});

it('shows text that came back after the release was published', () => {
  keepUnsaved(mine());
  render(dialog(release('1.0.0', { status: 'published' }), true, mine()));
  screen.getByText(/was published meanwhile/);
  expect(area().value).toBe('kept text');
  press('Close');
  expect(close).toHaveBeenCalledTimes(1);
  expect(hasUnsaved()).toBe(false);
});

it('refuses more than 20,000 characters and cuts nothing', () => {
  render(dialog(release('1.0.0')));
  write('x'.repeat(20_002));
  screen.getByText('2 characters too many, counted as Markdown.');
  expect(area().value).toHaveLength(20_002);
  expect(button('Save notes').disabled).toBe(true);
  write('x'.repeat(20_000));
  expect(button('Save notes').disabled).toBe(false);
});

it.each([
  ['a published release', release('1.0.0', { status: 'published' }), true],
  ['someone who may not write', release('1.0.0'), false],
])('only shows the notes to %s', (_, shown, canEdit) => {
  render(dialog(shown, canEdit));
  expect(screen.queryByRole('textbox')).toBeNull();
  screen.getByRole('table');
  expect(screen.queryByRole('button', { name: 'Save notes' })).toBeNull();
});
