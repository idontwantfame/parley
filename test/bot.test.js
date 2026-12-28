// src/bot.js against a fake Discord: slash commands, joining, leaving and what
// happens when Discord refuses something.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelType } from 'discord.js';
import { openDb } from '../src/store/db.js';
import { setGuildConfig } from '../src/store/config.js';
import { BotController } from '../src/bot-controller.js';
import { GUILD, VOICE, addChannel, addMember, command, fakeGuild, send, startFakeBot } from './helpers/fake-discord.js';

const quietLog = { log() {}, warn() {}, error() {} };

function setup(t, options = {}) {
  for (const method of ['log', 'warn', 'error']) t.mock.method(console, method, () => {});
  const audioRoot = mkdtempSync(join(tmpdir(), 'parley-bot-'));
  t.after(() => rmSync(audioRoot, { recursive: true, force: true }));
  const db = openDb(':memory:');
  const guild = fakeGuild();
  const voice = addChannel(guild, VOICE);
  const alice = addMember(voice, 'alice');
  const bot = startFakeBot({ db, audioRoot, guild, ...options });
  return { db, guild, voice, alice, bot, client: bot.client, audioRoot };
}

const refused = async () => { throw new Error('Unknown interaction'); };

test('a reply Discord refuses is handled where it happens and never becomes a client error', async (t) => {
  const { client, guild, alice } = setup(t);
  const errors = [];
  client.on('error', (e) => errors.push(e.message));
  for (const [name, options] of [
    ['leave'], ['summary'], ['post'], ['history'], ['status'], ['raw'], ['search', { keyword: 'x' }],
    ['ask', { question: 'x' }], ['recap'], ['journal'], ['campaign', { subcommand: 'list' }],
  ]) await send(client, command(guild, alice, name, { options, reply: refused }));
  assert.deepEqual(errors, []);
});

test('/join starts a recording and /leave ends it', async (t) => {
  const { db, client, guild, alice, bot } = setup(t);
  assert.match((await send(client, command(guild, alice, 'join'))).at(-1), /Recording started/);
  assert.equal(bot.manager.activeInGuild(GUILD)?.channelId, VOICE);
  assert.match(guild.nicknames.at(-1), /^\[REC\]/);
  assert.match((await send(client, command(guild, alice, 'leave'))).at(-1), /Stopped/);
  await bot.manager.waitForFinalize(5000);
  assert.equal(bot.manager.activeInGuild(GUILD), null);
  assert.deepEqual(db.listRecent(GUILD, 5), [], 'nobody spoke, so the empty meeting is removed');
});

test('/setup is refused without Manage Server and changes nothing', async (t) => {
  const { db, client, guild, alice } = setup(t);
  const replies = await send(client, command(guild, alice, 'setup', { options: { autojoin: true } }));
  assert.match(replies[0], /Manage Server/);
  assert.equal(db.sql.prepare('SELECT COUNT(*) AS n FROM guild_config').get().n, 0);
});

test('a rejected login is reported on the client instead of ending the process', async (t) => {
  let client;
  const reported = new Promise((resolve) => {
    ({ client } = setup(t, { login: async () => { throw new Error('An invalid token was provided.'); } }));
    client.on('error', resolve);
  });
  assert.match((await reported).message, /invalid token/);
});

// ── the controller's view of the connection ───────────────────────────────────
function controlled(t, { ready }) {
  const { db, guild, audioRoot, bot } = setup(t);
  const destroyed = [];
  const started = [];
  const startBot = () => {
    const next = started.length ? startFakeBot({ db, audioRoot, guild }) : bot;
    next.client.destroy = async () => { destroyed.push(next.client); };
    next.client.isReady = () => ready;
    started.push(next);
    return next;
  };
  const controller = new BotController({ db, audioRoot, startBot, hasCreds: () => true, log: quietLog });
  return { controller, started, destroyed };
}

test('an error on a live connection leaves the bot "ready"', async (t) => {
  const { controller, started } = controlled(t, { ready: true });
  await controller.start();
  started[0].client.emit('clientReady', started[0].client);
  started[0].client.emit('error', new Error('Unknown interaction'));
  assert.equal(controller.status().state, 'ready');
  assert.equal(controller.status().connected, true);
  assert.equal(controller.status().error, null);
});

test('start() after a connection error stops the old client first', async (t) => {
  const { controller, started, destroyed } = controlled(t, { ready: false });
  await controller.start();
  started[0].client.emit('error', new Error('An invalid token was provided.'));
  assert.equal(controller.status().state, 'error');
  await controller.start();
  assert.equal(started.length, 2);
  assert.deepEqual(destroyed, [started[0].client], 'exactly one client may be logged in');
  assert.equal(controller.client, started[1].client);
});

test('a connection Discord closes for good is shown as an error', async (t) => {
  const { controller, started } = controlled(t, { ready: true });
  await controller.start();
  started[0].client.emit('clientReady', started[0].client);
  started[0].client.emit('shardDisconnect', { code: 4004 }, 0);
  assert.equal(controller.status().state, 'error');
  assert.match(controller.status().error, /4004/);
});

test('people are told in the channel when the [REC] sign cannot be shown', async (t) => {
  const { client, guild, alice, voice, bot } = setup(t);
  guild.members.me.setNickname = async () => { throw new Error('Missing Permissions'); };
  await send(client, command(guild, alice, 'join'));
  assert.equal(voice.sent.length, 1);
  assert.match(voice.sent[0], /recording/i);
  assert.match(voice.sent[0], /Change Nickname/);
  await send(client, command(guild, alice, 'leave'));
  await bot.manager.waitForFinalize(5000);
  assert.equal(voice.sent.length, 1, 'one notice per meeting, none at the end');
});

test('without access to the voice chat, the notice goes to the notes channel', async (t) => {
  const { db, client, guild, alice, voice } = setup(t);
  const notes = addChannel(guild, 'notes', ChannelType.GuildText);
  client.channels.cache.set('notes', notes);
  setGuildConfig(db, GUILD, { notesChannelId: 'notes' });
  guild.members.me.setNickname = async () => { throw new Error('Missing Permissions'); };
  voice.send = async () => { throw new Error('Missing Access'); };
  await send(client, command(guild, alice, 'join'));
  assert.equal(notes.sent.length, 1);
});
