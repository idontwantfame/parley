import { expect, test, vi } from 'vitest';
import { screen } from '@testing-library/react';
import Analytics from '../src/pages/Analytics.jsx';
import { api } from '../src/api.js';
import { mockApi, renderPage } from './helpers.jsx';

const timeline = Array.from({ length: 30 }, (_, i) => ({ date: `2026-03-${String(i + 1).padStart(2, '0')}`, count: i < 5 ? 2 : 0 }));
const stats = { totalMeetings: 110, totalTalkMs: 0, totalUtterances: 0, todos: { total: 0, open: 0, done: 0 } };

test('the average per active day covers the same 30 days as the active days', async () => {
  mockApi({ stats: async () => ({ stats, leaderboard: [], timeline }) });
  await renderPage(<Analytics />);
  const tile = (label) => screen.getByText(label).parentElement.textContent;
  expect(tile('Avg / active day')).toBe('2.0Avg / active daymeetings, last 30 days');
  expect(tile('Total meetings')).toBe('110Total meetings10 on 5 days in the last 30 days');
});

test('the statistics are asked for in the time zone of the browser', async () => {
  vi.stubEnv('TZ', 'America/New_York');
  const fetch = vi.fn(async () => new Response('{}'));
  vi.stubGlobal('fetch', fetch);
  await api.stats('g1');
  expect(fetch).toHaveBeenCalledWith('/api/guilds/g1/stats?tz=America%2FNew_York');
});
