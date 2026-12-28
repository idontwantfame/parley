import { describe, expect, test, vi } from 'vitest';
import { fireEvent, screen } from '@testing-library/react';
import MeetingActions from '../src/components/meeting/MeetingActions.jsx';
import { meetingData, mockApi, renderPage, settle } from './helpers.jsx';

const row = (id) => ({ id, title: `Meeting ${id}`, started_at: '2026-03-01T10:00:00.000Z', utterance_count: 1 });
const onReload = vi.fn();

async function openPicker(calls) {
  onReload.mockClear();
  const api = mockApi({ meetings: async () => [row(4), row(3)], ...calls });
  await renderPage(<MeetingActions meeting={meetingData().meeting} regenerate={{ eligible: true }} onReload={onReload} />);
  fireEvent.click(screen.getByRole('button', { name: 'Meeting actions' }));
  await settle(() => fireEvent.click(screen.getByRole('menuitem', { name: 'Merge another meeting' })));
  return api;
}

describe('a merge that fails', () => {
  // The answer comes through the real API client, so error bodies are parsed for real.
  async function mergeAnswering(answer) {
    await openPicker();
    vi.stubGlobal('fetch', vi.fn(async () => answer()));
    fireEvent.click(screen.getByRole('checkbox', { name: /Meeting 4/ }));
    await settle(() => fireEvent.click(screen.getByRole('button', { name: 'Merge 1' })));
    expect(onReload).toHaveBeenCalledTimes(1);
    return screen.getByRole('alert').textContent;
  }
  const page = (status) => () => new Response('<html>Bad gateway</html>', { status });
  const json = (status, body) => () => new Response(JSON.stringify(body), { status });

  test.each([
    ['a 504 page from a proxy', page(504)],
    ['a 502 page from a proxy', page(502)],
    ['a lost connection', () => { throw new TypeError('Failed to fetch'); }],
  ])('%s leaves the outcome open', async (_name, answer) => {
    const text = await mergeAnswering(answer);
    expect(text).toMatch(/may or may not have been merged/);
    expect(text).not.toMatch(/summary failed/);
  });

  test.each([
    ['this server', { error: 'Quota used up.', merged: true }],
    ['an older server', { error: 'Quota used up.', merged: [4] }],
  ])('a failed summary reported by %s says that the merge itself went through', async (_name, body) => {
    expect(await mergeAnswering(json(502, body))).toMatch(/were merged, but the new summary failed/);
  });

  test('a refusal is shown in the picker as it is', async () => {
    expect(await mergeAnswering(json(409, { error: 'Meeting 4 is still being recorded.' }))).toBe('Meeting 4 is still being recorded.');
    expect(screen.getByText('Merge into this note')).toBeTruthy();
  });
});

describe('the merge picker', () => {
  test('pages back to older meetings and keeps what was picked', async () => {
    const newest = Array.from({ length: 100 }, (_, i) => row(300 - i));
    const api = await openPicker({ meetings: async (_g, { before } = {}) => (before ? [row(200), row(199)] : newest), mergeMeetings: async () => ({}) });
    fireEvent.click(screen.getByRole('checkbox', { name: /Meeting 300/ }));
    await settle(() => fireEvent.click(screen.getByRole('button', { name: 'Load older meetings' })));
    expect(api.meetings).toHaveBeenLastCalledWith('g1', { limit: 100, before: 201 });
    fireEvent.click(screen.getByRole('checkbox', { name: /Meeting 199/ }));
    expect(screen.queryByRole('button', { name: 'Load older meetings' })).toBeNull();
    await settle(() => fireEvent.click(screen.getByRole('button', { name: 'Merge 2' })));
    expect(api.mergeMeetings).toHaveBeenCalledWith(5, [300, 199]);
  });

  test('says when older meetings could not be loaded, and lets you try again', async () => {
    const newest = Array.from({ length: 100 }, (_, i) => row(300 - i));
    await openPicker({ meetings: async (_g, { before } = {}) => { if (before) throw new Error('No connection.'); return newest; } });
    await settle(() => fireEvent.click(screen.getByRole('button', { name: 'Load older meetings' })));
    expect(screen.getByText('No connection.')).toBeTruthy();
    expect(screen.getByRole('checkbox', { name: /Meeting 300/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Load older meetings' }).disabled).toBe(false);
  });

  test('has nothing more to load after a short page', async () => {
    await openPicker();
    expect(screen.getByRole('checkbox', { name: /Meeting 3/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Load older meetings' })).toBeNull();
  });
});
