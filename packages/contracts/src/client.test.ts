import { expect, it } from 'vitest';
import { UpdateOfferSchema } from './client';

const schema = UpdateOfferSchema.pick({ publishedAt: true, history: true, historyTruncated: true });
const publishedAt = '2026-12-01T00:00:00Z';
const entry = { publishedAt, version: '1.0.0', notes: '' };
const fields = { publishedAt, history: [entry], historyTruncated: false };

it.each(Object.keys(fields))('requires %s on current offers', (key) => {
  expect(schema.safeParse({ ...fields, [key]: undefined }).success).toBe(false);
});

it('allows 50 history entries but rejects 51', () => {
  const parse = (length: number) =>
    schema.safeParse({ ...fields, history: Array.from({ length }, () => entry) });
  expect(parse(50).success).toBe(true);
  expect(parse(51).success).toBe(false);
});
