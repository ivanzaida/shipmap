// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from './App';
import { SessionProvider } from './auth/session';
import { ToastProvider } from './components/toast';
import { hasUnsaved } from './notes/unsaved';

// Loading the editor takes longer than the default second on a busy computer.
configure({ asyncUtilTimeout: 5_000 });
vi.setConfig({ testTimeout: 20_000 });

const id = (digit: number) => `${String(digit).repeat(8)}-8b4d-4c5e-9f60-718293a4b5c6`;
const [ORG, APP, RELEASE, ANN, BOB] = [id(1), id(2), id(3), id(4), id(5)];
const AT = '2026-12-24T10:00:00.000Z';
const TABLE = '| a |\n| - |\n| 1 |';

const application = {
  id: APP,
  organizationId: ORG,
  slug: 'desk',
  name: 'Desk App',
  registrationEnabled: true,
  updateReportingEnabled: true,
  freshnessMode: 'off',
  defaultChannelId: null,
  createdAt: AT,
};
const release = {
  id: RELEASE,
  applicationId: APP,
  version: '1.3.0',
  status: 'draft',
  // A table keeps the dialog in Markdown mode, where text can be typed in jsdom.
  notes: TABLE,
  notesSha256: 'a'.repeat(64),
  createdAt: AT,
  publishedAt: null,
  revokedAt: null,
  revokeReason: null,
  signedManifest: null,
  artifacts: [],
};

/** The server: who signs in, and whether the session still works. */
let user: string;
let sessionWorks: boolean;

const answer = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const page = (items: unknown[]) => answer(200, { items, nextCursor: null });
const tokens = () => ({
  tokenType: 'Bearer',
  accessToken: 'access',
  accessTokenExpiresAt: AT,
  refreshToken: 'refresh',
  refreshTokenExpiresAt: AT,
});

function serve(url: string): Response {
  if (url === '/v1/instance') return answer(200, { emailEnabled: false });
  if (url === '/v1/auth/login') {
    sessionWorks = true;
    return answer(200, tokens());
  }
  if (url === '/v1/auth/logout') return new Response(null, { status: 204 });
  if (!sessionWorks) return answer(401, { code: 'unauthorized', message: 'x', requestId: 'r' });
  if (url === '/v1/auth/refresh') return answer(200, tokens());
  if (url === '/v1/me') {
    const membership = {
      organizationId: ORG,
      organizationSlug: 'acme',
      organizationName: 'Acme',
      role: 'owner',
    };
    return answer(200, {
      user: { id: user, email: 'a@example.test', displayName: 'Someone', instanceAdmin: false },
      memberships: [membership],
    });
  }
  if (url.includes('/releases?')) return page([release]);
  if (url.includes('/applications?')) return page([application]);
  if (url.includes('/channels?')) return page([]);
  return answer(404, { code: 'not_found', message: url, requestId: 'r' });
}

beforeEach(() => {
  user = ANN;
  sessionWorks = true;
  sessionStorage.setItem('shipmap.refreshToken', 'refresh');
  window.history.replaceState(null, '', '/acme/desk/releases');
  vi.stubGlobal('fetch', (url: string) => Promise.resolve(serve(url)));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  localStorage.clear();
});

const open = () =>
  render(
    <StrictMode>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <ToastProvider>
          <SessionProvider>
            <App />
          </SessionProvider>
        </ToastProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

async function writeUntilTheSessionEnds() {
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'Edit notes of 1.3.0' }));
  const area = await screen.findByRole('textbox', { name: 'What changed' });
  fireEvent.change(area, { target: { value: 'half a sentence' } });
  sessionWorks = false;
  press('Save notes');
  await screen.findByText(/The release notes you were writing are kept in this tab/);
}

async function signIn() {
  fireEvent.change(screen.getByLabelText(/Email/), { target: { value: 'a@example.test' } });
  fireEvent.change(screen.getByLabelText(/^Password/), { target: { value: 'x' } });
  press('Sign in');
  await screen.findByRole('button', { name: 'Edit notes of 1.3.0', hidden: true });
}

it('brings the text back after the session ended', async () => {
  await writeUntilTheSessionEnds();
  await signIn();
  await screen.findByText(/This is your text from/);
  expect(document.querySelector('.ProseMirror')?.textContent).toBe('half a sentence');
});

it('brings the text back after a reload', async () => {
  const { unmount } = open();
  fireEvent.click(await screen.findByRole('button', { name: 'Edit notes of 1.3.0' }));
  const area = await screen.findByRole('textbox', { name: 'What changed' });
  fireEvent.change(area, { target: { value: 'half a sentence' } });
  unmount();
  open();
  await screen.findByText(/This is your text from/);
  press('Cancel');
  press('Discard');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(hasUnsaved()).toBe(false);
});

it('keeps the text from another account that signs in', async () => {
  await writeUntilTheSessionEnds();
  user = BOB;
  await signIn();
  await waitFor(() => expect(hasUnsaved()).toBe(false));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('says nothing about notes when none were being written', async () => {
  sessionWorks = false;
  open();
  await screen.findByText(/Your session ended/);
  expect(screen.queryByText(/release notes/)).toBeNull();
});
