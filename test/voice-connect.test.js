import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getVoiceConnection } from '@discordjs/voice';
import { missingVoicePermission, JOIN_READY_TIMEOUT_MS } from '../src/voice/connect.js';

const channelWith = (granted) => ({
  guild: { members: { me: { permissionsIn: () => ({ has: (p) => granted.includes(p) }) } } },
});

test('the join handshake is bounded', () => {
  assert.equal(JOIN_READY_TIMEOUT_MS, 25_000);
});

test('missingVoicePermission names the first missing voice permission', () => {
  assert.equal(missingVoicePermission(channelWith(['Connect', 'Speak'])), null);
  assert.equal(missingVoicePermission(channelWith(['Speak'])), 'Connect');
  assert.equal(missingVoicePermission(channelWith(['Connect'])), 'Speak');
  assert.equal(missingVoicePermission({ guild: { members: { me: null } } }), 'Connect');
});

import { connectToChannel } from '../src/voice/connect.js';

test('connectToChannel refuses before joining when a permission is missing', async () => {
  await assert.rejects(
    connectToChannel({ id: 'c', ...channelWith(['Connect']) }, { botUser: {} }),
    /lacks \*\*Speak\*\* permission/,
  );
});

// A channel on a fake gateway: joining sends one payload and Discord answers nothing by itself.
function joinable(id) {
  const payloads = [];
  const guild = { id, members: { me: { permissionsIn: () => ({ has: () => true }) } },
    voiceAdapterCreator: () => ({ sendPayload: (payload) => { payloads.push(payload); return true; }, destroy() {} }) };
  return { payloads, channel: { id: 'c', guild, permissionsFor: () => null } };
}

test('connectToChannel resolves once the connection is ready, muted but not deaf', async () => {
  const { channel, payloads } = joinable('guild-ready');
  const pending = connectToChannel(channel, { botUser: {} });
  const connection = getVoiceConnection('guild-ready');
  connection.state = { ...connection.state, status: 'ready' };
  assert.equal(await pending, connection);
  assert.deepEqual([payloads[0].d.channel_id, payloads[0].d.self_mute, payloads[0].d.self_deaf], ['c', true, false]);
  connection.destroy();
});

test('connectToChannel gives up after the time limit and leaves no connection behind', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const logged = t.mock.method(console, 'error', () => {});
  const { channel } = joinable('guild-stuck');
  const pending = connectToChannel(channel, { botUser: {} });
  t.mock.timers.tick(JOIN_READY_TIMEOUT_MS);
  await assert.rejects(pending, /Voice connection failed while signalling/);
  assert.equal(getVoiceConnection('guild-stuck'), undefined);
  assert.match(String(logged.mock.calls[1].arguments[1]), /"sent":1/);
});
