import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { VoiceConnectionStatus } from '@discordjs/voice';
import { waitForReconnect, RECONNECT_READY_MS } from '../src/voice/reconnect.js';

// A stand-in VoiceConnection: @discordjs/voice's entersState only needs
// `state.status` plus status-named events.
function fakeConnection(status = VoiceConnectionStatus.Disconnected) {
  const c = new EventEmitter();
  c.state = { status };
  c.to = (next) => { c.state = { status: next }; c.emit(next); };
  return c;
}
const fast = { startMs: 30, readyMs: 60 };

test('the Ready wait after a reconnect starts is bounded (~20 s by default)', () => {
  assert.ok(RECONNECT_READY_MS >= 15_000 && RECONNECT_READY_MS <= 30_000);
});

test('a reconnect that reaches Ready is recovered', async () => {
  const c = fakeConnection();
  const result = waitForReconnect(c, fast);
  setTimeout(() => c.to(VoiceConnectionStatus.Connecting), 5);
  setTimeout(() => c.to(VoiceConnectionStatus.Ready), 15);
  assert.equal(await result, 'ready');
});

test('a disconnect that never starts reconnecting is gone', async () => {
  const c = fakeConnection();
  assert.equal(await waitForReconnect(c, fast), 'gone');
});

test('a reconnect stuck in Signalling/Connecting is reported stuck instead of hanging forever', async () => {
  const c = fakeConnection();
  const result = waitForReconnect(c, fast);
  setTimeout(() => c.to(VoiceConnectionStatus.Signalling), 5);
  assert.equal(await result, 'stuck');
});

// ── keepConnected: rejoin until the meeting is over ───────────────────────────
import { keepConnected, describeDisconnect, REJOIN_BACKOFF_MS } from '../src/voice/reconnect.js';
import { VoiceConnectionDisconnectReason } from '@discordjs/voice';

// A fake whose rejoin() follows `outcomes` in order: 'ready' reaches Ready,
// 'stuck' sits in Signalling, 'refused' fails like an unavailable gateway.
function rejoiningConnection(outcomes) {
  const c = fakeConnection();
  c.rejoins = 0;
  c.rejoin = () => {
    const outcome = outcomes[c.rejoins++] ?? 'stuck';
    if (outcome === 'refused') return false;
    c.to(VoiceConnectionStatus.Signalling);
    if (outcome === 'ready') setTimeout(() => c.to(VoiceConnectionStatus.Ready), 5);
    return true;
  };
  return c;
}
const noSleep = { ...fast, sleep: async () => {} };

test('a connection the library recovers by itself is not rejoined', async () => {
  const c = rejoiningConnection([]);
  const result = keepConnected(c, { ...noSleep, shouldContinue: () => true });
  setTimeout(() => c.to(VoiceConnectionStatus.Connecting), 5);
  setTimeout(() => c.to(VoiceConnectionStatus.Ready), 15);
  assert.equal(await result, 'ready');
  assert.equal(c.rejoins, 0);
});

test('a disconnect the library gives up on is rejoined', async () => {
  const c = rejoiningConnection(['ready']);
  assert.equal(await keepConnected(c, { ...noSleep, shouldContinue: () => true }), 'ready');
  assert.equal(c.rejoins, 1);
});

test('rejoining keeps trying, backing off between attempts, until one reaches Ready', async () => {
  const c = rejoiningConnection(['refused', 'stuck', 'refused', 'ready']);
  const waits = [];
  const attempts = [];
  const result = await keepConnected(c, {
    ...fast, shouldContinue: () => true,
    sleep: async (ms) => { waits.push(ms); },
    onRejoin: (attempt) => attempts.push(attempt),
  });
  assert.equal(result, 'ready');
  assert.deepEqual(attempts, [1, 2, 3, 4]);
  assert.deepEqual(waits, REJOIN_BACKOFF_MS.slice(0, 3));
});

test('the backoff stays at its longest delay however long the outage lasts', async () => {
  const outcomes = [...Array(REJOIN_BACKOFF_MS.length + 2).fill('refused'), 'ready'];
  const c = rejoiningConnection(outcomes);
  const waits = [];
  await keepConnected(c, { ...fast, shouldContinue: () => true, sleep: async (ms) => { waits.push(ms); } });
  const longest = REJOIN_BACKOFF_MS.at(-1);
  assert.deepEqual(waits.slice(-3), [longest, longest, longest]);
});

test('rejoining stops once the meeting is over', async () => {
  const c = rejoiningConnection([]);
  let live = true;
  const result = await keepConnected(c, {
    ...fast, shouldContinue: () => live,
    sleep: async () => { live = false; }, // e.g. /leave or auto-leave during the backoff
  });
  assert.equal(result, 'ended');
  assert.equal(c.rejoins, 1);
});

test('a meeting already over when the library gives up is not rejoined at all', async () => {
  const c = rejoiningConnection(['ready']);
  assert.equal(await keepConnected(c, { ...noSleep, shouldContinue: () => false }), 'ended');
  assert.equal(c.rejoins, 0);
});

test('a destroyed connection is never rejoined', async () => {
  const c = rejoiningConnection(['ready']);
  c.state = { status: VoiceConnectionStatus.Destroyed };
  assert.equal(await keepConnected(c, { ...noSleep, shouldContinue: () => true }), 'ended');
  assert.equal(c.rejoins, 0);
});

test('describeDisconnect names why the voice connection dropped', () => {
  assert.match(describeDisconnect({ reason: VoiceConnectionDisconnectReason.WebSocketClose, closeCode: 4014 }), /4014/);
  assert.match(describeDisconnect({ reason: VoiceConnectionDisconnectReason.AdapterUnavailable }), /gateway/i);
  assert.match(describeDisconnect({ reason: VoiceConnectionDisconnectReason.EndpointRemoved }), /voice server/i);
  assert.equal(typeof describeDisconnect({}), 'string');
});
