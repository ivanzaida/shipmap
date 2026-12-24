import { z } from 'zod';

/**
 * Release notes that are being written, kept in this tab for when the page
 * goes away before they are saved: the session ends, or the tab is reloaded.
 * `sessionStorage`, like the refresh token, is gone when the tab is closed.
 */
const PREFIX = 'shipmap.unsavedNotes.';

const UnsavedNotesSchema = z.object({
  /** Whose text it is. Another account in the same tab must not see it. */
  userId: z.string(),
  applicationId: z.string(),
  releaseId: z.string(),
  notes: z.string(),
  /** `notesSha256` of the notes the text started from. */
  baseSha256: z.string(),
  writtenAt: z.iso.datetime(),
});
export type UnsavedNotes = z.infer<typeof UnsavedNotesSchema>;

const keys = (): string[] => Object.keys(sessionStorage).filter((key) => key.startsWith(PREFIX));

function read(key: string): UnsavedNotes | null {
  try {
    const parsed = UnsavedNotesSchema.safeParse(JSON.parse(sessionStorage.getItem(key) ?? ''));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function keepUnsaved(unsaved: UnsavedNotes): void {
  try {
    sessionStorage.setItem(PREFIX + unsaved.releaseId, JSON.stringify(unsaved));
  } catch {
    // Storage is full. The text is still in the dialog; what was kept before stays.
  }
}

/** Forgets the text of a release; with `notes`, only when it is that text. */
export function dropUnsaved(releaseId: string, notes?: string): void {
  const key = PREFIX + releaseId;
  if (notes === undefined || read(key)?.notes === notes) sessionStorage.removeItem(key);
}

/** On Sign out nothing stays; when someone signs in, only their own text does. */
export function dropUnsavedExceptOf(userId: string | null): void {
  for (const key of keys()) {
    if (userId === null || read(key)?.userId !== userId) sessionStorage.removeItem(key);
  }
}

export const hasUnsaved = (): boolean => keys().some((key) => read(key) !== null);

export const unsavedOf = (userId: string, applicationId: string): UnsavedNotes[] =>
  keys()
    .map(read)
    .filter((found) => found !== null)
    .filter((found) => found.userId === userId && found.applicationId === applicationId);
