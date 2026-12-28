import { expect, test, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import SidecarControl from '../src/components/SidecarControl.jsx';
import { SystemProvider, useSystem } from '../src/SystemContext.jsx';
import { advance, deferred, httpError, mockApi, settle, systemStatus } from './helpers.jsx';

let system;
function Bot() {
  system = useSystem();
  return <p>{system.status?.bot.state ?? 'unknown'}</p>;
}
const bot = (state) => systemStatus({ bot: { state, connected: state === 'ready', hasCreds: true } });

async function start(replies) {
  vi.useFakeTimers();
  const api = mockApi({ systemStatus: () => replies() });
  render(<SystemProvider><Bot /></SystemProvider>);
  await settle();
  return api.systemStatus;
}

test('a disconnect is noticed although nothing was starting', async () => {
  let state = 'ready';
  await start(async () => bot(state));
  expect(screen.getByText('ready')).toBeTruthy();
  state = 'error';
  await advance(60_000);
  expect(screen.getByText('error')).toBeTruthy();
});

test('the idle poll is slow, and faster while something starts', async () => {
  let state = 'ready';
  const calls = await start(async () => bot(state));
  await advance(60_000);
  expect(calls.mock.calls.length).toBeLessThanOrEqual(5);
  state = 'starting';
  await advance(30_000);
  calls.mockClear();
  await advance(15_000);
  expect(calls.mock.calls.length).toBeGreaterThanOrEqual(9);
});

test('a hidden tab does not poll', async () => {
  const calls = await start(async () => bot('ready'));
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  calls.mockClear();
  await advance(120_000);
  expect(calls).not.toHaveBeenCalled();
});

test('a server without the status route is not asked again and again', async () => {
  const calls = await start(async () => { throw httpError(404); });
  await advance(120_000);
  expect(calls).toHaveBeenCalledTimes(1);
});

test('a slow older reply does not replace a newer status', async () => {
  const [older, newer] = [deferred(), deferred()];
  const replies = [Promise.resolve(bot('ready')), older.promise, newer.promise];
  await start(() => replies.shift());
  await settle(() => { void system.refresh(); void system.refresh(); });
  await settle(() => newer.resolve(bot('stopped')));
  await settle(() => older.resolve(bot('ready')));
  expect(screen.getByText('stopped')).toBeTruthy();
});

test('replies slower than the poll still update the status', async () => {
  const [first, second] = [deferred(), deferred()];
  const replies = [Promise.resolve(bot('starting')), first.promise, second.promise];
  await start(() => replies.shift());
  await settle(() => { void system.refresh(); void system.refresh(); });
  await settle(() => first.resolve(bot('ready')));
  expect(screen.getByText('ready')).toBeTruthy();
});

test('a sidecar in its own container shows what is wrong with it', () => {
  render(<SidecarControl sys={{ sidecar: { managed: false, state: 'stopped', error: 'The transcription sidecar stopped answering.' } }} />);
  expect(screen.getByText('The transcription sidecar stopped answering.')).toBeTruthy();
});
