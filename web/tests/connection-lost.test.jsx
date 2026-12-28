import { describe, expect, test, vi } from 'vitest';
import { fireEvent, screen } from '@testing-library/react';
import Campaign from '../src/pages/Campaign.jsx';
import Dashboard from '../src/pages/Dashboard.jsx';
import Live from '../src/pages/Live.jsx';
import { advance, httpError, mockApi, renderPage, settle } from './helpers.jsx';

const session = { meetingId: 9, channelId: 'c1', channelName: 'Standup', phase: 'recording', startedAt: '2026-03-02T10:00:00.000Z', attendees: [] };

describe('one failed poll of the live recordings', () => {
  // The first poll answers with a recording, the second fails with `error`.
  async function failSecondPoll(page, error, calls = {}) {
    vi.useFakeTimers();
    let failing = false;
    mockApi({ live: async () => { if (failing) throw error; return { live: [session] }; }, ...calls });
    await renderPage(page);
    expect(screen.getByText('Standup')).toBeTruthy();
    failing = true;
    await advance(4000);
    return () => { failing = false; };
  }

  test('keeps the recordings and says that the connection is lost', async () => {
    const recover = await failSecondPoll(<Live />, new TypeError('Failed to fetch'));
    expect(screen.getByText('Standup')).toBeTruthy();
    expect(screen.getByText(/Connection lost, retrying/)).toBeTruthy();
    recover();
    await advance(4000);
    expect(screen.getByText('Standup')).toBeTruthy();
    expect(screen.queryByText(/Connection lost/)).toBeNull();
  });

  test.each([401, 404])('a %i, which is final, still clears them', async (status) => {
    await failSecondPoll(<Live />, httpError(status));
    expect(screen.queryByText('Standup')).toBeNull();
    expect(screen.queryByText(/Connection lost/)).toBeNull();
  });

  test('says so on the dashboard too', async () => {
    await failSecondPoll(<Dashboard />, httpError(503), { meetings: async () => [], stats: async () => stats, todos: async () => [] });
    expect(screen.getByText('Standup')).toBeTruthy();
    expect(screen.getByText(/Connection lost, retrying/)).toBeTruthy();
  });
});

const stats = {
  stats: { totalMeetings: 7, doneMeetings: 7, people: 2, totalUtterances: 3, totalTalkMs: 0, todos: { total: 0, open: 0, done: 0 } },
  leaderboard: [], timeline: [],
};

describe('a failed refresh of the dashboard', () => {
  test('keeps what was loaded and offers to try again', async () => {
    vi.useFakeTimers();
    let live = [session];
    let failing = false;
    mockApi({
      live: async () => ({ live }), meetings: async () => [], todos: async () => [],
      stats: async () => { if (failing) throw httpError(503, 'Service unavailable'); return stats; },
    });
    await renderPage(<Dashboard />);
    // The recording ends, which refreshes the page.
    live = []; failing = true;
    await advance(4000);
    expect(screen.getByText('Meetings recorded')).toBeTruthy();
    expect(screen.queryByText("Couldn't load dashboard")).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('Service unavailable');
    failing = false;
    await settle(() => fireEvent.click(screen.getByRole('button', { name: 'Retry' })));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('the first load still shows the error page', async () => {
    mockApi({ meetings: async () => [], todos: async () => [], stats: async () => { throw httpError(503, 'Service unavailable'); } });
    await renderPage(<Dashboard />);
    expect(screen.getByText("Couldn't load dashboard")).toBeTruthy();
  });
});

test('a campaign that was deleted during a journal update is not asked for again and again', async () => {
  vi.useFakeTimers();
  const data = {
    campaign: { id: 3, name: 'Test campaign', guild_id: 'g1', journal: '', journal_status: 'updating' },
    channels: [], sessions: [], unassigned: [],
  };
  let deleted = false;
  const api = mockApi({ voiceChannels: async () => [], campaign: async () => { if (deleted) throw httpError(404, 'Campaign not found.'); return data; } });
  await renderPage(<Campaign />, { path: '/campaigns/:id', url: '/campaigns/3' });
  deleted = true;
  api.campaign.mockClear();
  await advance(60_000);
  expect(api.campaign).toHaveBeenCalledTimes(1);
  expect(screen.getByText('Campaign not found.')).toBeTruthy();
});
