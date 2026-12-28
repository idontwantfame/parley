// What the slash commands answer (src/commands/handlers.js, fake Discord).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, PermissionFlagsBits } from 'discord.js';
import { openDb } from '../src/store/db.js';
import { getGuildConfig } from '../src/store/config.js';
import { createInteractionHandler } from '../src/commands/handlers.js';
import { COMMAND_CATALOG } from '../src/commands/definitions.js';
import { GUILD, VOICE, addChannel, addMember, command, fakeGuild } from './helpers/fake-discord.js';

const ADMIN = [PermissionFlagsBits.ManageGuild];

function setup(t, models = {}) {
  t.mock.method(console, 'error', () => {});
  const db = openDb(':memory:');
  const guild = fakeGuild();
  const voiceChannel = addChannel(guild, VOICE);
  const alice = addMember(voiceChannel, 'alice');
  const text = addChannel(guild, 'text', ChannelType.GuildText);
  const voice = { accepting: () => true, activeChannel: () => null, joiningChannel: () => null, listActive: () => [], cancelJoin: () => false };
  const handle = createInteractionHandler({ db, voice, env: { gemini: { apiKey: 'k' }, openai: {} }, ...models });
  const run = async (name, options = {}, permissions = []) => {
    const interaction = command(guild, alice, name, { options, permissions });
    interaction.channel = text;
    await handle(interaction);
    return interaction.replies.join('\n');
  };
  const id = Number(db.createMeeting({ guildId: GUILD, channelId: VOICE, channelName: 'Voice', startedAt: '2026-03-04T05:06:07Z' }));
  db.addAttendee(id, 'alice', 'Alice');
  db.addUtterance({ meetingId: id, userId: 'alice', displayName: 'Alice', startMs: 1, endMs: 2, text: 'the budget is fine' });
  db.saveSummary(id, { title: 'Budget', tldr: 'All good.', topics: [], decisions: [], openQuestions: [], actionItems: [] }, [], 'm');
  db.setMeetingStatus(id, 'done', '2026-03-04T06:06:07Z');
  return { db, guild, text, run, id };
}

test('/summary, /history, /status, /raw and /search answer from this server only', async (t) => {
  const { db, run, id } = setup(t);
  const foreign = Number(db.createMeeting({ guildId: 'other', channelId: 'c', channelName: 'Secret', startedAt: '2026-03-05T05:06:07Z' }));
  db.addUtterance({ meetingId: foreign, userId: 'x', displayName: 'Xavier', startMs: 1, endMs: 2, text: 'the secret budget' });
  db.saveSummary(foreign, { tldr: 'Secret plan.', actionItems: [] }, [], 'm');
  assert.match(await run('summary'), /All good/);
  assert.match(await run('history'), new RegExp(`#${id}`));
  assert.match(await run('status'), new RegExp(`#${id}`));
  assert.match(await run('raw'), /the budget is fine/);
  assert.match(await run('search', { keyword: 'budget' }), /Alice: the budget is fine/);
  assert.match(await run('search', { keyword: 'nothing' }), /No matches/);
  for (const name of ['summary', 'raw', 'post']) assert.match(await run(name, { meeting: foreign }), /No (summary|meeting) found/, name);
  const all = await Promise.all(['history', 'status'].map((name) => run(name)).concat(run('search', { keyword: 'budget' })));
  assert.doesNotMatch(all.join('\n'), /Secret|secret|Xavier/);
});

test('/post sends the notes to the channel, in a thread when that is set and possible', async (t) => {
  const { run, text } = setup(t);
  const thread = { id: 'thread', sent: [], send: async (m) => { thread.sent.push(m.content); } };
  text.threads = { create: async () => thread };
  assert.match(await run('post'), /thread <#thread>/);
  assert.match(thread.sent.join(''), /All good/);
  text.threads = { create: async () => { throw new Error('Missing Permissions'); } };
  assert.match(await run('post'), /in this channel/);
  assert.match(text.sent.join(''), /All good/);
});

test('/campaign creates, lists and links, and /journal shows the journal', async (t) => {
  const { db, guild, run } = setup(t);
  assert.match(await run('journal'), /No campaign found/);
  assert.match(await run('campaign', { subcommand: 'create', name: 'Curse' }), /Manage Server/);
  assert.equal(db.listCampaigns(GUILD).length, 0);
  assert.match(await run('campaign', { subcommand: 'create', name: 'Curse', voice_channel: guild.channels.cache.get(VOICE), include_past: true }, ADMIN), /Created campaign \*\*Curse\*\*.*Added 1 earlier recording /s);
  assert.match(await run('campaign', { subcommand: 'list' }), /Curse.*1 session /);
  assert.match(await run('journal'), /The journal is empty/);
  db.setCampaignJournal(db.listCampaigns(GUILD)[0].id, '## Party\n- Thorin');
  assert.match(await run('journal'), /Thorin/);
});

test('/setup by an admin saves valid settings and explains invalid ones', async (t) => {
  const { db, run } = setup(t);
  assert.match(await run('setup', { autojoin: true, language: 'de' }, ADMIN), /./);
  assert.deepEqual((({ autoJoin, language }) => ({ autoJoin, language }))(getGuildConfig(db, GUILD)), { autoJoin: true, language: 'de' });
  assert.match(await run('setup', { provider: 'openai' }, ADMIN), /❌.*OPENAI_API_KEY/);
  assert.equal(getGuildConfig(db, GUILD).summarizerProvider, 'gemini');
});

test('one person gets five questions a minute, one at a time', async (t) => {
  const asked = [];
  let answer;
  const { db, run } = setup(t, { askCampaign: (_db, _id, question) => { asked.push(question); return new Promise((resolve) => { answer = resolve; }); } });
  db.createCampaign({ guildId: GUILD, name: 'Curse' });
  const first = run('ask', { question: 'one' });
  assert.match(await run('ask', { question: 'two' }), /still being answered/);
  answer('Because.');
  assert.match(await first, /Because/);
  for (let i = 0; i < 4; i++) {
    const next = run('ask', { question: 'more' });
    await new Promise((resolve) => setImmediate(resolve));
    answer('Yes.');
    await next;
  }
  assert.match(await run('ask', { question: 'six' }), /5 questions per minute/);
  assert.equal(asked.length, 5);
});

test('every command in the catalog has a handler', async (t) => {
  const { run } = setup(t, { askCampaign: async () => 'x', recapCampaign: async () => 'x' });
  for (const { name } of COMMAND_CATALOG) {
    const root = name.replace(/^\//, '').split(' ')[0];
    assert.notEqual(await run(root, { subcommand: 'list', question: 'x', keyword: 'x' }, ADMIN), '', root);
  }
});
