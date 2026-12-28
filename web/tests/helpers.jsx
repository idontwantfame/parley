import { act, render } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { vi } from 'vitest';
import { api } from '../src/api.js';
import { AuthProvider } from '../src/AuthContext.jsx';
import { SystemProvider } from '../src/SystemContext.jsx';
import { GuildProvider } from '../src/GuildContext.jsx';
import { LiveProvider } from '../src/LiveContext.jsx';

/** A promise the test settles itself, to control the order of replies. */
export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** The error the API client throws for a failed response. */
export const httpError = (status, message = `HTTP ${status}`) => Object.assign(new Error(message), { status });

/** Run `fn` (or nothing) and let every settled promise reach the page. */
export const settle = (fn = () => {}) => act(async () => { await fn(); });

const STEP_MS = 500;
/**
 * Move fake timers forward, including the promises they start. In steps, because
 * React renders (and stops or starts timers) only when an act() ends.
 */
export async function advance(ms) {
  for (let left = ms; left > 0; left -= STEP_MS) {
    await act(async () => { await vi.advanceTimersByTimeAsync(Math.min(STEP_MS, left)); });
  }
}

const settled = {
  managed: true,
  bot: { state: 'ready', connected: true, hasCreds: true, guildCount: 1 },
  connection: { discordToken: { set: true }, discordClientId: { value: '1' } },
  sidecar: null,
};
export const systemStatus = (patch = {}) => ({ ...settled, ...patch });

/** Replace API calls. Signed in as an admin with one server unless told otherwise. */
export function mockApi(calls = {}, { isAdmin = true } = {}) {
  const all = {
    me: async () => ({ authEnabled: true, user: { id: 1, username: 'tester', isAdmin } }),
    guilds: async () => [{ id: 'g1', name: 'Test server' }],
    systemStatus: async () => systemStatus(),
    live: async () => ({ live: [] }),
    ...calls,
  };
  return Object.fromEntries(Object.entries(all).map(([name, fn]) => [name, vi.spyOn(api, name).mockImplementation(fn)]));
}

export function Providers({ children }) {
  return (
    <AuthProvider>
      <SystemProvider>
        <GuildProvider>
          <LiveProvider>{children}</LiveProvider>
        </GuildProvider>
      </SystemProvider>
    </AuthProvider>
  );
}

/** Render one page at `url`, with the real providers and a second route to leave to. */
export async function renderPage(element, { path = '/', url = path } = {}) {
  localStorage.setItem('parley-guild', 'g1');
  const router = createMemoryRouter([{ path, element }, { path: '*', element: <p>Another page</p> }], { initialEntries: [url] });
  const view = render(<Providers><RouterProvider router={router} /></Providers>);
  await settle();
  return { ...view, router };
}

const note = {
  meeting: {
    id: 5, guild_id: 'g1', status: 'done', source: 'discord', channel_name: 'General', transcription_complete: 1,
    started_at: '2026-03-02T10:00:00.000Z', ended_at: '2026-03-02T11:00:00.000Z',
  },
  summary: { created_at: '2026-03-02T11:01:00.000Z', talktime: [], notes: { title: 'Weekly planning', tldr: 'We planned the week.' } },
  attendees: [], utterances: [], todos: [], neighbors: {}, progress: null, deliveryTarget: null,
  retry: { eligible: false, action: 'resummarize', reason: null },
  regenerate: { eligible: true, reason: null },
  hasAudio: false, audioOriginMs: null,
};
/** What GET /api/meetings/:id returns. `meeting` is merged into the default one. */
export const meetingData = ({ meeting, ...rest } = {}) => ({ ...note, ...rest, meeting: { ...note.meeting, ...meeting } });
