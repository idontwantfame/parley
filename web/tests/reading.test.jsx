import { describe, expect, test, vi } from 'vitest';
import { fireEvent, screen } from '@testing-library/react';
import Reading from '../src/pages/Reading.jsx';
import { advance, deferred, httpError, meetingData, mockApi, renderPage, settle } from './helpers.jsx';

const open = (url = '/meetings/5') => renderPage(<Reading />, { path: '/meetings/:id', url });
const incomplete = (meeting = {}, rest = {}) => meetingData({
  meeting: { transcription_complete: 0, ...meeting }, retry: { eligible: true, action: 'retranscribe', reason: null }, ...rest,
});

describe('an incomplete transcript', () => {
  test('is reported on a finished meeting, and an admin can retry it', async () => {
    const api = mockApi({ meeting: async () => incomplete({ transcription_failures: 3 }), retryMeeting: async () => ({ ok: true }),
      meetingProgress: () => new Promise(() => {}) });
    await open();
    expect(screen.getByText(/3 speaking turns could not be transcribed/)).toBeTruthy();
    await settle(() => fireEvent.click(screen.getByRole('button', { name: 'Retry transcription' })));
    expect(api.retryMeeting).toHaveBeenCalledWith(5);
  });

  test('is reported without a number for a meeting that has none stored', async () => {
    mockApi({ meeting: async () => incomplete({ transcription_failures: null }) });
    await open();
    expect(screen.getByText(/Some speaking turns could not be transcribed/)).toBeTruthy();
  });

  test('is reported to members, who are sent to an admin', async () => {
    mockApi({ meeting: async () => incomplete({ transcription_failures: 1 }) }, { isAdmin: false });
    await open();
    expect(screen.getByText(/1 speaking turn could not be transcribed/)).toBeTruthy();
    expect(screen.getByText('Ask an admin to retry this meeting.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull();
  });

  test('is still reported when the audio is gone, without a Retry', async () => {
    mockApi({ meeting: async () => incomplete({ transcription_failures: 2 }, { retry: { eligible: false, action: 'resummarize', reason: null } }) });
    await open();
    expect(screen.getByText(/2 speaking turns could not be transcribed/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull();
  });

  test('turns that were never recorded are reported to everyone, without a Retry', async () => {
    mockApi({ meeting: async () => meetingData({ meeting: { lost_turns: 2, transcription_failures: 0 } }) }, { isAdmin: false });
    await open();
    expect(screen.getByText('2 speaking turns could not be recorded and are missing from this meeting.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull();
    expect(screen.queryByText(/could not be transcribed/)).toBeNull();
  });

  test('both kinds of missing turns are reported together', async () => {
    mockApi({ meeting: async () => incomplete({ lost_turns: 1, transcription_failures: 4 }) });
    await open();
    expect(screen.getByText('1 speaking turn could not be recorded and is missing from this meeting.')).toBeTruthy();
    expect(screen.getByText(/4 speaking turns could not be transcribed/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry transcription' })).toBeTruthy();
  });

  test('a complete meeting shows none of this', async () => {
    mockApi({ meeting: async () => meetingData({ meeting: { lost_turns: 0, transcription_failures: 0 } }) });
    await open();
    expect(screen.getByText('Weekly planning')).toBeTruthy();
    expect(screen.queryByText(/could not be/)).toBeNull();
  });

  test('a retry that repaired the meeting is never reported as failed', async () => {
    vi.useFakeTimers();
    const reload = deferred();
    const replies = [Promise.resolve(incomplete({ transcription_failures: 1 })), reload.promise];
    const polls = [{ progress: { stage: 'summarizing' }, status: 'processing' }, { progress: null, status: 'done' }];
    mockApi({ meeting: () => replies.shift(), retryMeeting: async () => ({ ok: true }), meetingProgress: async () => polls.shift() });
    await open();
    await settle(() => fireEvent.click(screen.getByRole('button', { name: 'Retry transcription' })));
    await advance(3000);
    expect(polls).toHaveLength(0);
    expect(screen.queryByText(/ended without fixing/)).toBeNull();
    await settle(() => reload.resolve(meetingData()));
    expect(screen.queryByText(/could not be transcribed/)).toBeNull();
  });
});

const todo = (id, task) => ({ id, task, done: 0, assignees: [] });
const titled = (title, rest = {}) => meetingData({ ...rest, summary: { notes: { title }, talktime: [] }, todos: [todo(1, 'First task'), todo(2, 'Second task')] });

describe('audio that is deleted by itself', () => {
  const audioExpiresAt = '2026-04-15T12:00:00.000Z';

  test('a failed meeting says until when it can be retried', async () => {
    mockApi({ meeting: async () => meetingData({ meeting: { status: 'transcription_failed' }, audioExpiresAt, retry: { eligible: true, action: 'retranscribe', reason: null } }) });
    await open();
    expect(screen.getByText(/audio is deleted on .*April 15/i)).toBeTruthy();
  });

  test('so does a meeting that waits for speaker names', async () => {
    mockApi({ meeting: async () => meetingData({ meeting: { status: 'speaker_review' }, audioExpiresAt }) });
    await open();
    expect(screen.getByText(/audio is deleted on .*April 15/i)).toBeTruthy();
  });

  test('nothing is said when it stays', async () => {
    mockApi({ meeting: async () => meetingData({ meeting: { status: 'transcription_failed' }, audioExpiresAt: null }) });
    await open();
    expect(screen.queryByText(/is deleted on/)).toBeNull();
  });
});

describe('reloading a meeting', () => {
  // Ticking an action item reloads the meeting: two ticks, two reloads.
  async function twoReloads() {
    const [first, second] = [deferred(), deferred()];
    const replies = [Promise.resolve(titled('Loaded')), first.promise, second.promise];
    mockApi({ meeting: () => replies.shift(), setTodoDone: async () => ({}) });
    await open();
    await settle(() => fireEvent.click(screen.getByRole('checkbox', { name: 'First task' })));
    await settle(() => fireEvent.click(screen.getByRole('checkbox', { name: 'Second task' })));
    expect(replies).toHaveLength(0);
    return { first, second };
  }

  test('an older reply never replaces a newer one', async () => {
    const { first, second } = await twoReloads();
    await settle(() => second.resolve(titled('Newest')));
    await settle(() => first.resolve(titled('Outdated')));
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Newest');
  });

  test('an older failure is not shown over a newer reply', async () => {
    const { first, second } = await twoReloads();
    await settle(() => second.resolve(titled('Newest')));
    await settle(() => first.reject(httpError(500, 'Old failure')));
    expect(screen.queryByText('Old failure')).toBeNull();
  });

  test('a reload asked for by the previous meeting does not disturb the one now open', async () => {
    const [tick, next] = [deferred(), deferred()];
    const api = mockApi({
      meeting: (id) => (id === '6' ? next.promise : Promise.resolve(titled('Meeting five', { neighbors: { newer: { id: 6, title: 'Meeting six' } } }))),
      setTodoDone: () => tick.promise,
    });
    await open();
    await settle(() => fireEvent.click(screen.getByRole('checkbox', { name: 'First task' })));
    await settle(() => fireEvent.click(screen.getByRole('link', { name: /Meeting six/ })));
    await settle(() => tick.resolve({}));
    await settle(() => next.resolve(titled('Meeting six', { meeting: { id: 6 } })));
    expect(api.meeting).toHaveBeenCalledWith('6');
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Meeting six');
  });
});

describe('naming the voices of a recording', () => {
  const voices = (...names) => meetingData({ meeting: { source: 'import' },
    attendees: names.map((display_name, i) => ({ user_id: `import-5-${i + 1}`, display_name })) });
  const field = (n) => screen.getByRole('textbox', { name: `Name for voice ${n}` });
  const type = (n, value) => fireEvent.change(field(n), { target: { value } });

  test('a failure in between says which names were saved and keeps the others to retry', async () => {
    const replies = [voices('Speaker 1', 'Speaker 2', 'Speaker 3'), voices('Voice A', 'Speaker 2', 'Speaker 3'), voices('Voice A', 'Voice B', 'Voice C')];
    let failing = true;
    const api = mockApi({
      meeting: async () => replies.shift(),
      setSpeakerName: async (_g, id) => { if (failing && id === 'import-5-2') throw httpError(500, 'Database is busy.'); return {}; },
    });
    await open();
    type(1, 'Voice A'); type(2, 'Voice B'); type(3, 'Voice C');
    await settle(() => fireEvent.click(screen.getByRole('button', { name: 'Save names' })));

    const alert = screen.getByRole('alert').textContent;
    expect(alert).toContain('Database is busy.');
    expect(alert).toContain('Saved: voice 1.');
    expect(alert).toContain('Not saved: voice 2, voice 3.');
    expect(api.meeting).toHaveBeenCalledTimes(2); // the saved name reaches the page
    expect([1, 2, 3].map((n) => field(n).value)).toEqual(['Voice A', 'Voice B', 'Voice C']);

    failing = false;
    api.setSpeakerName.mockClear();
    await settle(() => fireEvent.click(screen.getByRole('button', { name: 'Save names' })));
    expect(api.setSpeakerName.mock.calls.map((c) => c.slice(1))).toEqual([['import-5-2', 'Voice B'], ['import-5-3', 'Voice C']]);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('clearing a name brings the label back', async () => {
    const replies = [voices('Voice A'), voices('Speaker 1')];
    mockApi({ meeting: async () => replies.shift(), setSpeakerName: async () => ({ name: null }) });
    await open();
    type(1, '');
    await settle(() => fireEvent.click(screen.getByRole('button', { name: 'Save names' })));
    expect(field(1).value).toBe('Speaker 1');
    expect(screen.getByRole('button', { name: /Regenerate notes with these names/ })).toBeTruthy();
  });
});

describe('a meeting waiting for speaker names', () => {
  const review = () => meetingData({ meeting: { status: 'speaker_review' }, summary: null, hasAudio: true });

  test('offers neither the question box nor Delete recording, which the server refuses', async () => {
    mockApi({ meeting: async () => review() });
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Meeting actions' }));
    expect(screen.getByRole('menuitem', { name: /Download recording/ })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: /Delete recording/ })).toBeNull();
    expect(screen.queryByText('Ask this meeting')).toBeNull();
  });

  test('a finished meeting keeps both', async () => {
    mockApi({ meeting: async () => meetingData({ hasAudio: true }) });
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Meeting actions' }));
    expect(screen.getByRole('menuitem', { name: /Delete recording/ })).toBeTruthy();
    expect(screen.getByText('Ask this meeting')).toBeTruthy();
  });
});

describe('following a job on a meeting', () => {
  const running = () => meetingData({ meeting: { status: 'processing' }, summary: null, progress: { stage: 'summarizing' } });
  const regenerating = () => meetingData({ regenerate: { eligible: true, state: 'running' } });

  test('progress polling ends when the meeting was deleted', async () => {
    vi.useFakeTimers();
    const replies = [async () => running(), async () => { throw httpError(404, 'meeting not found'); }];
    const api = mockApi({ meeting: () => replies.shift()(), meetingProgress: async () => { throw httpError(404, 'meeting not found'); } });
    await open();
    await advance(60_000);
    expect(api.meetingProgress).toHaveBeenCalledTimes(1);
    expect(screen.getByText('meeting not found')).toBeTruthy();
    expect(screen.queryByText('Generating notes…')).toBeNull();
  });

  test('regeneration polling ends when the meeting was deleted', async () => {
    vi.useFakeTimers();
    const replies = [async () => regenerating(), async () => { throw httpError(404, 'meeting not found'); }];
    const api = mockApi({ meeting: () => replies.shift()(), regenerationStatus: async () => { throw httpError(404, 'meeting not found'); } });
    await open();
    await advance(60_000);
    expect(api.regenerationStatus).toHaveBeenCalledTimes(1);
    expect(screen.getByText('meeting not found')).toBeTruthy();
  });

  test('a short connection problem does not end it', async () => {
    vi.useFakeTimers();
    const api = mockApi({ meeting: async () => running(), meetingProgress: async () => { throw new TypeError('Failed to fetch'); } });
    await open();
    await advance(10_000);
    expect(api.meetingProgress.mock.calls.length).toBeGreaterThan(2);
    expect(screen.getByText('Generating notes…')).toBeTruthy();
  });
});
