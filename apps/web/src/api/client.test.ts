// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ApiClient } from './client';

const KEY = 'shipmap.refreshToken';
const answer = (status: number, body: unknown = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** What the server says when the session is refreshed. */
let refresh: () => Promise<Response>;
let ended: boolean;
let client: ApiClient;

beforeEach(async () => {
  sessionStorage.clear();
  ended = false;
  vi.stubGlobal('fetch', (url: string) => {
    if (url === '/v1/auth/login') return Promise.resolve(answer(200, tokens));
    if (url === '/v1/auth/refresh') return refresh();
    return Promise.resolve(answer(401, { code: 'unauthorized', message: 'Expired' }));
  });
  client = new ApiClient();
  await client.login('a@example.test', 'x');
  client.onSessionChange((signedIn) => (ended = !signedIn));
});
afterEach(() => vi.unstubAllGlobals());

const tokens = {
  tokenType: 'Bearer',
  accessToken: 'access',
  accessTokenExpiresAt: '2026-12-24T10:00:00.000Z',
  refreshToken: 'refresh',
  refreshTokenExpiresAt: '2026-12-25T10:00:00.000Z',
};
const save = () => client.patch('/v1/releases/1', { notes: 'text' }, z.unknown());

it.each([400, 401, 403])(
  'ends the session when the refresh is rejected with %i',
  async (status) => {
    refresh = () => Promise.resolve(answer(status));
    await expect(save()).rejects.toMatchObject({ status: 401 });
    expect(ended).toBe(true);
    expect(sessionStorage.getItem(KEY)).toBeNull();
  },
);

it.each([
  ['the server fails', () => Promise.resolve(answer(503))],
  ['there were too many requests', () => Promise.resolve(answer(429))],
  ['the server cannot be reached', () => Promise.reject(new TypeError('Failed to fetch'))],
])('keeps the session when %s', async (_, response) => {
  refresh = response;
  // The request itself still fails: nothing passes without a valid token.
  await expect(save()).rejects.toMatchObject({ status: 401 });
  expect(ended).toBe(false);
  expect(sessionStorage.getItem(KEY)).toBe('refresh');
});
