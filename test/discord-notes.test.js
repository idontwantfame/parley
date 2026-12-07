import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderNotes, renderNotesChunks, groupActionItems, chunk } from '../src/delivery/discord-notes.js';
import { LANGUAGES } from '../src/adapters/summarizer/languages.js';
import { postNotes } from '../src/delivery/post.js';
import { neutralizeMaskedLinks } from '../src/delivery/discord-safe.js';
import { MessageFlags, MessageFlagsBitField } from 'discord.js';

const notes = {
  tldr: 'We discussed the launch.',
  topics: [{ title: 'Launch', points: ['date set', 'owners assigned'] }],
  decisions: ['Launch on Friday'],
  openQuestions: ['Who writes the post?'],
  actionItems: [
    { assignee: 'Alice', task: 'finish API' },
    { assignee: 'Alice', task: 'write tests' },
    { assignee: null, task: 'book venue' },
  ],
};
const talktime = [{ displayName: 'Alice', ms: 60000, words: 120, pct: 75 }, { displayName: 'Bob', ms: 20000, words: 40, pct: 25 }];

test('talk time includes recorded duration, speakers, words and individual durations', () => {
  const meta = { date: '2026-10-01T10:00:00Z', endedAt: '2026-10-01T11:02:03Z', summaryLanguage: 'nl' };
  const md = renderNotes(notes, talktime, meta);
  assert.match(md, /\*\*Vergaderduur:\*\* 1 uur 2 min 3 sec/);
  assert.match(md, /\*\*Sprekers:\*\* 2/);
  assert.match(md, /\*\*Totaal woorden:\*\* 160/);
  assert.match(md, /Alice: 75% \(1 min · 120 woorden\)/);
  assert.match(md, /Bob: 25% \(20 sec · 40 woorden\)/);
  const chunks = renderNotesChunks(notes, talktime, meta, 180);
  assert.ok(chunks.every((part) => part.length <= 180));
  assert.equal(chunks.filter((part) => part.includes('Vergaderduur')).length, 1);
});

test('missing or invalid meeting timestamps never produce a guessed duration', () => {
  for (const endedAt of [undefined, 'invalid', '2026-10-01T09:59:59Z']) {
    const md = renderNotes(notes, talktime, { date: '2026-10-01T10:00:00Z', endedAt });
    assert.doesNotMatch(md, /Meeting duration|NaN/);
    assert.match(md, /Total words/);
  }
});

test('duration remains visible without speaker data and supports zero duration', () => {
  const md = renderNotes(notes, [], { date: '2026-10-01T10:00:00Z', endedAt: '2026-10-01T10:00:00Z' });
  assert.match(md, /Meeting duration:\*\* 0 sec/);
  assert.doesNotMatch(md, /Speakers|Total words/);
});

test('Discord delivery passes the recorded end time to the rendered messages', async () => {
  const sent = [];
  await postNotes({
    client: { channels: { fetch: async () => ({ send: async (text) => sent.push(text) }) } },
    meeting: { channel_id: 'voice', channel_name: 'Crew', started_at: '2026-10-01T10:00:00Z', ended_at: '2026-10-01T10:45:00Z' },
    cfg: { summaryLanguage: 'nl' }, notes, talktime,
  });
  assert.match(sent.map((part) => part.content).join('\n'), /\*\*Vergaderduur:\*\* 45 min/);
  assert.ok(sent.every((part) => part.content.length <= 1900 && part.allowedMentions.parse.length === 0));
});

test('groupActionItems groups by assignee with Unassigned bucket', () => {
  const g = groupActionItems(notes.actionItems);
  assert.deepEqual(g.get('Alice'), ['finish API', 'write tests']);
  assert.deepEqual(g.get('Unassigned'), ['book venue']);
});

test('renderNotes includes all sections and per-person tasks', () => {
  const md = renderNotes(notes, talktime, { channelName: 'general', date: '2026-06-04' });
  assert.match(md, /We discussed the launch/);
  assert.match(md, /Launch on Friday/);
  assert.match(md, /Who writes the post/);
  assert.match(md, /- \*\*Alice:\*\* finish API/);
  assert.match(md, /finish API/);
  assert.match(md, /Unassigned/);
  assert.match(md, /Alice.*75%/s);
  assert.match(md, /Meeting Notes — general · 4 June 2026/);
  assert.doesNotMatch(md, /\[ \]/);
});

test('Dutch notes use Dutch labels and a readable meeting date', () => {
  const md = renderNotes(notes, talktime, {
    channelName: 'Crew Voice 1', date: '2026-09-23T18:34:10.512Z', summaryLanguage: 'nl',
  });
  assert.match(md, /^# 📝 Notulen — Crew Voice 1 · 23 september 2026/m);
  assert.match(md, /## 💬 Onderwerpen/);
  assert.match(md, /## 🎯 Actiepunten/);
  assert.match(md, /\*\*Niet toegewezen:\*\* book venue/);
  assert.match(md, /120 woorden/);
  assert.doesNotMatch(md, /T18:34/);
});

test('every supported summary language has localized Discord labels and continuations', () => {
  const expected = {
    de: ['Besprechungsnotizen', 'Themen', 'Aufgaben', 'Nicht zugewiesen', 'Fortsetzung'],
    en: ['Meeting Notes', 'Topics', 'Action Items', 'Unassigned', 'continued'],
    es: ['Acta de reunión', 'Temas', 'Tareas', 'Sin asignar', 'continuación'],
    fr: ['Compte rendu', 'Sujets abordés', 'Actions à mener', 'Non attribué', 'suite'],
    it: ['Verbale della riunione', 'Argomenti', 'Azioni da svolgere', 'Non assegnato', 'continuazione'],
    pt: ['Ata da reunião', 'Tópicos', 'Ações pendentes', 'Não atribuído', 'continuação'],
    nl: ['Notulen', 'Onderwerpen', 'Actiepunten', 'Niet toegewezen', 'vervolg'],
    pl: ['Notatki z sesji', 'Tematy', 'Zadania', 'Bez przypisania', 'ciąg dalszy'],
    ru: ['Протокол встречи', 'Темы', 'Задачи', 'Не назначено', 'продолжение'],
    ja: ['会議メモ', '議題', 'アクション項目', '担当者未定', '続き'],
    zh: ['会议纪要', '议题', '待办事项', '未分配', '续'],
  };
  assert.deepEqual(Object.keys(expected).sort(), LANGUAGES.map(({ code }) => code).sort());

  const longNotes = {
    ...notes,
    topics: [{ title: 'Launch', points: Array.from({ length: 12 }, (_, i) => `Point ${i}: ${'details '.repeat(6)}`) }],
  };
  for (const [code, [title, topics, actions, unassigned, continued]] of Object.entries(expected)) {
    const meta = { channelName: 'Crew', date: '2026-09-23T18:34:10.512Z', summaryLanguage: code };
    const md = renderNotes(notes, talktime, meta);
    assert.ok(md.includes(`# 📝 ${title} — Crew · `), code);
    assert.ok(md.includes(`## 💬 ${topics}`), code);
    assert.ok(md.includes(`## 🎯 ${actions}`), code);
    assert.ok(md.includes(`**${unassigned}:**`), code);
    assert.ok(!md.includes('T18:34'), code);

    const parts = renderNotesChunks(longNotes, [], meta, 250);
    assert.ok(parts.every((part) => part.length <= 250), code);
    assert.ok(parts.some((part) => part.includes(`(${continued})`)), code);
  }
});

test('an unresolved summary language falls back to English labels', () => {
  const md = renderNotes(notes, [], { summaryLanguage: 'auto', date: '2026-09-23' });
  assert.match(md, /## 💬 Topics/);
  assert.match(md, /## 🎯 Action Items/);
});

test('long topics repeat their context when Discord messages split', () => {
  const longNotes = {
    tldr: 'We planned the event.',
    topics: [{ title: 'Event logistics', points: Array.from({ length: 8 }, (_, i) => `Point ${i + 1}: ${'details '.repeat(5).trim()}`) }],
    decisions: ['Proceed'], openQuestions: [], actionItems: [],
  };
  const parts = renderNotesChunks(longNotes, [], {
    channelName: 'Crew', date: '2026-09-23', summaryLanguage: 'nl',
  }, 180);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((part) => part.length <= 180));
  assert.ok(parts.some((part) => part.includes('**Event logistics (vervolg)**')));
  assert.ok(parts.every((part) => !part.trimEnd().endsWith('## 💬 Onderwerpen')));
  for (let i = 1; i <= 8; i++) {
    assert.equal(parts.filter((part) => part.includes(`Point ${i}:`)).length, 1);
  }
});

test('topics without points and oversized lines remain deliverable', () => {
  const longNotes = {
    tldr: 'Short summary',
    topics: [{ title: 'Unresolved topic', points: [] }, { title: 'Details', points: ['Z'.repeat(2400)] }],
    decisions: [], openQuestions: [], actionItems: [],
  };
  const parts = renderNotesChunks(longNotes, [], { channelName: 'Crew', date: '2026-09-23' });
  assert.ok(parts.every((part) => part.length <= 1900));
  assert.ok(parts.some((part) => part.includes('**Unresolved topic**')));
  assert.equal(parts.join('').split('Z').length - 1, 2400);
});

test('renderNotes heads the post with the title and keeps channel and date below it', () => {
  const meta = { channelName: 'general', date: '2026-06-04T10:00:00Z' };
  const titled = renderNotes({ ...notes, title: 'Launch plan' }, talktime, meta);
  const untitled = renderNotes(notes, talktime, meta);
  const header = untitled.split('\n')[0];
  assert.match(header, /^# 📝 Meeting Notes — general · /);
  assert.ok(titled.startsWith(`# 📝 Launch plan\n_${header.slice('# 📝 '.length)}_\n`), titled.split('\n', 2).join('\n'));
});

test('a post that links to the full notes keeps the title and TL;DR only', () => {
  const full = { ...notes, title: 'Launch plan' };
  assert.deepEqual(postedNotes(full, 'https://parley.example/meetings/7'), { title: 'Launch plan', tldr: notes.tldr });
  assert.equal(postedNotes(full, null), full);
});

test('notes thread names lead with the title and keep the date', () => {
  assert.equal(notesThreadName('general', '2026-06-04T10:00:00Z', 'Launch plan'), 'Launch plan · 2026-06-04');
  const long = notesThreadName('general', '2026-06-04T10:00:00Z', 'x'.repeat(200));
  assert.equal(long.length, 100);
  assert.match(long, /x… · 2026-06-04$/);
});

test('chunk splits text under the limit on newlines', () => {
  const parts = chunk('a\nb\nc', 3);
  assert.ok(parts.every((p) => p.length <= 3));
  assert.equal(parts.join('\n'), 'a\nb\nc');
});

test('chunk hard-splits a single line longer than the limit', () => {
  const long = 'x'.repeat(25);
  const parts = chunk(long, 10);
  assert.ok(parts.every((p) => p.length <= 10));
  assert.equal(parts.join(''), long);
});

test('renderNotes omits empty optional sections but keeps Action Items', () => {
  const md = renderNotes(
    { tldr: 'hi', topics: [], decisions: [], openQuestions: [], actionItems: [] },
    [],
    { channelName: 'g', date: 'd' }
  );
  assert.doesNotMatch(md, /## 💬 Topics/);
  assert.doesNotMatch(md, /## ✅ Decisions/);
  assert.doesNotMatch(md, /## ❓ Open Questions/);
  assert.doesNotMatch(md, /## 🎙️ Talk Time/);
  assert.match(md, /## 🎯 Action Items/);
  assert.match(md, /_None_/);
});

test('chunk leaves short text as a single piece', () => {
  assert.deepEqual(chunk('short', 1900), ['short']);
});

import { notesThreadName, postedNotes } from '../src/delivery/post.js';

test('notes thread names never exceed Discord\'s 100-character limit', () => {
  const longName = '🎲'.repeat(30) + 'x'.repeat(70); // a 100-char channel name
  const name = notesThreadName(longName, '2026-10-01T10:00:00Z');
  assert.ok(name.length <= 100, `length ${name.length}`);
  assert.match(name, /^Notes — /);
  assert.match(name, / 2026-10-01$/, 'the date stays visible');
  assert.doesNotMatch(name, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/, 'no split surrogate pair');
});

test('short notes thread names are unchanged', () => {
  assert.equal(notesThreadName('Crew', '2026-10-01T10:00:00Z'), 'Notes — Crew 2026-10-01');
  assert.equal(notesThreadName('Crew', '2026-10-01T10:00:00Z', ''), 'Notes — Crew 2026-10-01');
});

test('Discord delivery creates threads with a safe name', async () => {
  const created = [];
  const thread = { send: async () => {} };
  const channel = {
    type: 0, // ChannelType.GuildText
    send: async () => {},
    threads: { create: async (opts) => { created.push(opts.name); return thread; } },
  };
  await postNotes({
    client: { channels: { fetch: async () => channel } },
    meeting: { channel_id: 'v', channel_name: 'n'.repeat(100), started_at: '2026-10-01T10:00:00Z', ended_at: '2026-10-01T10:45:00Z' },
    cfg: { useThread: true }, notes, talktime,
  });
  assert.equal(created.length, 1);
  assert.ok(created[0].length <= 100);
});

test('masked links in model or transcript text are shown with their real destination', () => {
  assert.equal(neutralizeMaskedLinks('see [the docs](https://evil.example/x) now'), 'see the docs (https://evil.example/x) now');
  assert.equal(neutralizeMaskedLinks('[a](<https://e.example>) and [b](https://f.example "title")'),
    'a (https://e.example) and b (https://f.example)');
  assert.equal(neutralizeMaskedLinks('[[nested]](https://g.example)'), '[nested] (https://g.example)');
  assert.equal(neutralizeMaskedLinks('a plain [note] and (aside)'), 'a plain [note] and (aside)');
});

test('Discord notes neutralise masked links; the Markdown export keeps the text as written', () => {
  const tricky = { ...notes, tldr: 'Read [this](https://phish.example/login)', decisions: ['Use [x](https://y.example)'] };
  const discord = renderNotesChunks(tricky, [], { channelName: '[c](https://z.example)' }).join('\n');
  assert.doesNotMatch(discord, /\]\(/);
  assert.match(discord, /this \(https:\/\/phish\.example\/login\)/);
  assert.match(renderNotes(tricky, [], {}), /\[this\]\(https:\/\/phish\.example\/login\)/);
});

test('posted notes suppress link previews (embeds) and mentions', async () => {
  const sent = [];
  await postNotes({
    client: { channels: { fetch: async () => ({ send: async (message) => sent.push(message) }) } },
    meeting: { channel_id: 'voice', channel_name: 'Crew', started_at: '2026-10-01T10:00:00Z' },
    cfg: {}, notes, talktime: [],
  });
  assert.ok(sent.length > 0);
  for (const message of sent) {
    assert.equal(new MessageFlagsBitField(message.flags).has(MessageFlags.SuppressEmbeds), true);
    assert.deepEqual(message.allowedMentions, { parse: [] });
  }
});
