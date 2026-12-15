import { z } from 'zod';
import { ApiError } from './api-error';

const CursorSchema = z.object({ t: z.iso.datetime(), i: z.uuid() });

export interface CursorPosition {
  createdAt: Date;
  id: string;
}

export function encodeCursor(position: CursorPosition): string {
  return Buffer.from(
    JSON.stringify({ t: position.createdAt.toISOString(), i: position.id }),
    'utf8',
  ).toString('base64url');
}

export function decodeCursor(cursor: string | undefined): CursorPosition | null {
  if (cursor === undefined) {
    return null;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw ApiError.validation([{ path: 'cursor', message: 'invalid cursor' }]);
  }
  const parsed = CursorSchema.safeParse(raw);
  if (!parsed.success) {
    throw ApiError.validation([{ path: 'cursor', message: 'invalid cursor' }]);
  }
  return { createdAt: new Date(parsed.data.t), id: parsed.data.i };
}

/** Splits a `limit + 1` result into a page and the cursor for the next one. */
export function toPage<T extends { createdAt: Date; id: string }, R>(
  rows: T[],
  limit: number,
  map: (row: T) => R,
): { items: R[]; nextCursor: string | null } {
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const last = pageRows[pageRows.length - 1];
  return {
    items: pageRows.map(map),
    nextCursor: hasMore && last ? encodeCursor(last) : null,
  };
}
