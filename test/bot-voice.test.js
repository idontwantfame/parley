// When the bot starts and ends recordings by itself (src/bot.js, fake Discord).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/store/db.js';
import { setGuildConfig } from '../src/store/config.js';
import { AUTO_LEAVE_GRACE_MS } from '../src/voice/guild-voice-gate.js';
import { GUILD, VOICE, addChannel, addMember, command, fakeConnection, fakeGuild, send, startFakeBot } from './helpers/fake-discord.js';

const turns = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve)); };

function setup(t, options = {}) {
  for (const method of ['log', 'warn', 'error']) t.mock.method(console, method, () => {});
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const audioRoot = mkdtempSync(join(tmpdir(), 'parley-bot-'));
  t.after(() => rmSync(audioRoot, { recursive: true, force: true }));
  const db = openDb(':memory:');
  const guild = fakeGuild();
  const voice = addChannel(guild, VOICE);
  const alice = addMember(voice, 'alice');
  const bot = startFakeBot({ db, audioRoot, guild, ...options });
  const { client, manager } = bot;
  const moved = async (member, from, to) => {
    from?.members.delete(member.id);
    to?.members.set(member.id, member);
    const state = (channel) => ({ id: member.id, guild, channel, channelId: channel?.id ?? null });
    client.emit('voiceStateUpdate', state(from), state(to));
    await turns();
  };
  return { db, guild, voice, alice, bot, client, manager, moved, recording: () => manager.activeInGuild(GUILD)?.channelId ?? null };
}

const bob = (voice) => { const member = addMember(voice, 'bob'); voice.members.delete('bob'); return member; };

test('with auto-join on, the second person starts the recording', async (t) => {
  const { db, voice, moved, recording } = setup(t);
  setGuildConfig(db, GUILD, { autoJoin: false });
  await moved(bob(voice), null, voice);
  assert.equal(recording(), null, 'not when it is off');
  voice.members.delete('bob');
  setGuildConfig(db, GUILD, { autoJoin: true });
  await moved(bob(voice), null, voice);
  assert.equal(recording(), VOICE);
});

test('a recording ends when people stay away, but not during a short drop', async (t) => {
  const { db, voice, moved, manager, recording } = setup(t);
  setGuildConfig(db, GUILD, { autoJoin: true });
  const second = bob(voice);
  await moved(second, null, voice);
  await moved(second, voice, null);
  t.mock.timers.tick(AUTO_LEAVE_GRACE_MS - 1);
  await moved(second, null, voice);
  t.mock.timers.tick(AUTO_LEAVE_GRACE_MS);
  await turns();
  assert.equal(recording(), VOICE, 'back in time');
  await moved(second, voice, null);
  t.mock.timers.tick(AUTO_LEAVE_GRACE_MS);
  await turns();
  assert.equal(recording(), null);
  assert.equal(manager.listActive().length, 0);
});

test('a failed join is reported and not repeated at once', async (t) => {
  let attempts = 0;
  const { db, voice, moved, recording } = setup(t, { connect: async () => { attempts += 1; throw new Error('Voice connection failed'); } });
  setGuildConfig(db, GUILD, { autoJoin: true });
  const second = bob(voice);
  await moved(second, null, voice);
  await moved(second, voice, null);
  await moved(second, null, voice);
  assert.equal(attempts, 1);
  assert.equal(recording(), null);
});

async function recordingBot(t, options) {
  const ctx = setup(t, options);
  await send(ctx.client, command(ctx.guild, ctx.alice, 'join'));
  assert.equal(ctx.recording(), VOICE);
  return { ...ctx, connection: ctx.manager.connectionOf(GUILD, VOICE) };
}

test('moving the bot to another channel ends the recording instead of mixing two channels', async (t) => {
  const { client, guild, voice, recording } = await recordingBot(t);
  const other = addChannel(guild, 'other');
  client.emit('voiceStateUpdate', { id: 'bot', guild, channel: voice, channelId: VOICE }, { id: 'bot', guild, channel: other, channelId: 'other' });
  await turns();
  assert.equal(recording(), null);
});

test('a connection that is destroyed ends the recording', async (t) => {
  const { connection, recording } = await recordingBot(t);
  connection.destroy();
  await turns();
  assert.equal(recording(), null);
});

// Let the waits of the reconnect logic pass, one after the other.
async function pass(t, times) {
  for (let i = 0; i < times; i++) { t.mock.timers.tick(30_000); await turns(5); }
}

test('a dropped connection is joined again and the recording goes on', async (t) => {
  const { connection, recording } = await recordingBot(t);
  let attempts = 0;
  connection.rejoin = () => {
    attempts += 1;
    connection.state = { status: attempts < 3 ? 'signalling' : 'ready' };
    return true;
  };
  connection.state = { status: 'disconnected' };
  connection.emit('disconnected', { status: 'ready' }, { status: 'disconnected', reason: 0, closeCode: 4006 });
  await pass(t, 8);
  assert.equal(attempts, 3);
  assert.equal(recording(), VOICE);
});

test('a dropped connection whose channel was deleted ends the recording', async (t) => {
  const { client, connection, recording } = await recordingBot(t);
  connection.rejoin = () => assert.fail('there is nothing to join');
  client.channels.cache.delete(VOICE);
  connection.state = { status: 'disconnected' };
  connection.emit('disconnected', { status: 'ready' }, { status: 'disconnected', reason: 0, closeCode: 4014 });
  await pass(t, 2);
  assert.equal(recording(), null);
});

test('/leave while the bot is still joining cancels the recording', async (t) => {
  let connected;
  const { client, guild, alice, recording } = setup(t, { connect: () => new Promise((resolve) => { connected = resolve; }) });
  const join = command(guild, alice, 'join');
  await send(client, join);
  assert.match((await send(client, command(guild, alice, 'leave'))).at(-1), /Cancelled/);
  const connection = fakeConnection();
  connected(connection);
  await turns();
  assert.equal(recording(), null);
  assert.equal(connection.state.status, 'destroyed');
});
