// A transcript that is incomplete, or a provider that answers oddly or asks to
// wait, must be handled as such: never as silence, and never as a full success.
import { config } from '../src/config/env.js';
config.autoExport = false;
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/store/db.js';
import { setGuildConfig } from '../src/store/config.js';
import { createOpenAICompatibleSTT } from '../src/adapters/stt/openai-compatible.js';
import { transcribeFile } from '../src/adapters/stt-client.js';
import { getSummarizer } from '../src/adapters/summarizer/index.js';
import { FakeSummarizer } from '../src/adapters/summarizer/fake.js';
import { catchUpJournal, foldMeetingIntoJournal } from '../src/campaign/journal.js';
import { processMeeting } from '../src/pipeline/orchestrator.js';
import { retryEligible, retryMeeting, retryPlan } from '../src/pipeline/retry.js';
import { transcribeTracks } from '../src/pipeline/transcribe.js';
import { renderNotesChunks } from '../src/delivery/discord-notes.js';
import { renderMeetingMarkdown, readMeetingExport } from '../src/delivery/meeting-export.js';
import { postNotes } from '../src/delivery/post.js';
import { LANGUAGES } from '../src/adapters/summarizer/languages.js';

const readFile = async () => Buffer.alloc(6400);
const reply = (status, body, headers = {}) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });

function openai(replies, deps = {}) {
  const waits = [];
  let clock = 0;
  const calls = [];
  const fetchImpl = async () => {
    calls.push(clock);
    const next = replies.length > 1 ? replies.shift() : replies[0];
    if (next instanceof Error) throw next;
    return next();
  };
  const stt = createOpenAICompatibleSTT({ baseUrl: 'http://x/v1', apiKey: 'k', label: 'OpenAI STT' }, {
    fetchImpl, readFile, random: () => 0, now: () => clock,
    sleep: async (ms) => { waits.push(ms); clock += ms; },
    ...deps,
  });
  return { stt, waits, calls };
}

// ── An unexpected 200 reply is a failure, not silence ───────────────────────

test('a 200 reply without a transcript is a failure for both providers', async () => {
  for (const body of [{ status: 'queued', id: 'abc' }, {}, null, [], { text: null }]) {
    const cloud = openai([() => reply(200, body)]);
    await assert.rejects(cloud.stt('/a.pcm', { model: 'whisper-1' }), /OpenAI STT sent no transcript/, JSON.stringify(body));
    assert.equal(cloud.calls.length, 1, 'the same odd reply is not asked for again');
    await assert.rejects(
      transcribeFile('/a.pcm', {}, { baseUrl: 'http://s', readFile, sleep: async () => {}, fetchImpl: async () => reply(200, body) }),
      /sent no transcript/, JSON.stringify(body));
  }
});

test('an empty text is still silence', async () => {
  const { stt } = openai([() => reply(200, { text: '' })]);
  const track = { userId: 'u', displayName: 'A', startMs: 0, pcmPath: '/a.pcm' };
  assert.deepEqual(await transcribeTracks([track], { sttProvider: 'openai' }, { stt }), { utterances: [], failures: [] });
  const local = await transcribeFile('/a.pcm', {}, { baseUrl: 'http://s', readFile, fetchImpl: async () => reply(200, { text: '', words: [] }) });
  assert.equal(local.text, '');
});

// ── Rate limits are waited for ──────────────────────────────────────────────

test('a rate limit is waited out as long as the provider asks', async () => {
  const limited = () => reply(429, 'slow down', { 'retry-after': '2' });
  const { stt, waits } = openai([limited, limited, () => reply(200, { text: 'ok' })]);
  assert.equal((await stt('/a.pcm', {})).text, 'ok');
  assert.deepEqual(waits, [2000, 2000]);
});

test('other temporary failures back off for longer each time, then give up', async () => {
  const { stt, waits, calls } = openai([() => reply(503, 'overloaded')]);
  await assert.rejects(stt('/a.pcm', {}), /HTTP 503: overloaded/);
  assert.deepEqual(waits, [1000, 2000, 4000, 8000]);
  assert.equal(calls.length, 5);
});

test('one rate limit pauses every parallel request, not only the one that hit it', async () => {
  let clock = 0;
  const sent = [];
  let first = true;
  const stt = createOpenAICompatibleSTT({ baseUrl: 'http://x/v1', apiKey: 'k' }, {
    readFile, random: () => 0, now: () => clock,
    sleep: async (ms) => { clock += ms; },
    fetchImpl: async () => {
      sent.push(clock);
      if (first) { first = false; return reply(429, 'slow down', { 'retry-after': '5' }); }
      return reply(200, { text: 'ok' });
    },
  });
  const one = stt('/a.pcm', {});
  await one;
  first = true;
  sent.length = 0;
  const start = clock;
  const limited = stt('/b.pcm', {});
  while (sent.length === 0) await new Promise((r) => setImmediate(r));
  await Promise.all([limited, stt('/c.pcm', {})]);
  assert.ok(sent.slice(1).every((at) => at >= start + 5000), `sent at ${sent.map((at) => at - start)}`);
});

test('a used-up quota and a wait beyond the limit fail at once', async () => {
  const quota = openai([() => reply(429, { error: { code: 'insufficient_quota', message: 'You exceeded your current quota' } })]);
  await assert.rejects(quota.stt('/a.pcm', {}), /insufficient_quota/);
  assert.equal(quota.calls.length, 1);
  // Like OpenAI's own reply, which has the code after a long message.
  const long = openai([() => reply(429, { error: { message: `You exceeded your current quota, ${'please check your plan. '.repeat(10)}`, type: 'insufficient_quota' } })]);
  await assert.rejects(long.stt('/a.pcm', {}), (err) => err.message.length < 300);
  assert.equal(long.calls.length, 1);
  const tomorrow = openai([() => reply(429, 'daily limit', { 'retry-after': '3600' })]);
  await assert.rejects(tomorrow.stt('/a.pcm', {}), /daily limit/);
  assert.deepEqual(tomorrow.waits, []);
});

test('while a provider stays down, later turns are not waited for as long', async () => {
  const { stt, calls } = openai([() => reply(500, 'down')]);
  await assert.rejects(stt('/a.pcm', {}));
  const before = calls.length;
  await assert.rejects(stt('/b.pcm', {}));
  assert.equal(calls.length - before, 2);
});

// ── A summarizer that cannot be built ───────────────────────────────────────

const env = { gemini: {}, openai: { apiKey: 'k', baseUrl: 'http://x/v1' } };
const spoken = [{ userId: 'u1', displayName: 'Alice', startMs: 0, endMs: 1000, text: 'hello team' }];
function meeting(status = 'processing') {
  const db = openDb(':memory:');
  const id = db.createMeeting({ guildId: 'g', channelId: 'c', channelName: 'general', startedAt: '2026-01-01T10:00:00Z' });
  db.setMeetingStatus(id, status, '2026-01-01T11:00:00Z');
  return { db, id };
}

test('a missing summarizer key ends as summary_failed with the transcript saved', async () => {
  const { db, id } = meeting();
  const err = await processMeeting(db, id, {
    tracks: [{}], cfg: { summarizerProvider: 'gemini' }, transcribe: async () => ({ utterances: spoken, failures: [] }),
  }).catch((e) => e);
  assert.match(err.userMessage, /GEMINI_API_KEY is not set/);
  assert.equal(db.getMeeting(id).status, 'summary_failed');
  assert.equal(db.listUtterances(id).length, 1);
});

test('the fallback takes over when the primary provider has no key', async () => {
  const cfg = { summarizerProvider: 'gemini', summarizerFallbackProvider: 'fake' };
  const summarizer = getSummarizer(cfg, env);
  const notes = await summarizer.summarize('Alice: hello', { attendees: [] });
  assert.ok(notes.tldr);
  assert.equal(summarizer.lastUsed, 'fake:');
});

test('a journal update without a usable summarizer rejects and is recorded on the campaign', async () => {
  const { db, id } = meeting('done');
  db.addUtterance({ meetingId: id, ...spoken[0] });
  const campaignId = db.createCampaign({ guildId: 'g', name: 'C' });
  db.setMeetingCampaign(id, campaignId);
  let promise;
  assert.doesNotThrow(() => { promise = foldMeetingIntoJournal(db, id, { cfg: { summarizerProvider: 'gemini' }, env }); });
  await assert.rejects(promise, /GEMINI_API_KEY/);
  assert.equal(db.getCampaign(campaignId).journal_status, 'error');
});

// ── Incomplete transcripts ──────────────────────────────────────────────────

const failure = (n) => Array.from({ length: n }, (_, i) => ({ userId: `x${i}`, displayName: 'X', error: 'no' }));
const run = (db, id, utterances, failures) => processMeeting(db, id, {
  tracks: [{}, {}], cfg: { summarizerProvider: 'fake' }, summarizer: new FakeSummarizer(),
  transcribe: async () => ({ utterances, failures }),
});
const line = (text) => ({ userId: 'u1', displayName: 'Alice', startMs: 0, endMs: 1000, text });

test('the number of turns without a transcript is stored with the meeting', async () => {
  const { db, id } = meeting();
  await run(db, id, spoken, failure(3));
  assert.equal(db.getMeeting(id).transcription_failures, 3);
  await run(db, id, spoken, []);
  assert.equal(db.getMeeting(id).transcription_failures, 0);
});

test('the Discord notes and the export say what is missing', async () => {
  const { db, id } = meeting();
  db.setLostTurns(id, 1);
  await run(db, id, spoken, failure(2));
  const sent = [];
  const channel = { guildId: 'g', send: async (m) => sent.push(m.content) };
  const { notes, talktime } = db.getSummary(id);
  await postNotes({ client: { channels: { fetch: async () => channel } }, meeting: db.getMeeting(id), cfg: {}, notes, talktime });
  assert.match(sent[0], /⚠️ .*missing: 3/);
  const md = renderMeetingMarkdown(readMeetingExport(db, id));
  assert.match(md, /Transcript is incomplete: 2 speaking turns could not be transcribed\./);
  assert.match(md, /1 speaking turn could not be recorded/);
  for (const { code } of LANGUAGES) {
    assert.match(renderNotesChunks(notes, [], { summaryLanguage: code, missingTurns: 4 })[0], /⚠️ .*4/, code);
    assert.doesNotMatch(renderNotesChunks(notes, [], { summaryLanguage: code, missingTurns: 0 })[0], /⚠️/, code);
  }
});

test('a retry that does worse keeps the earlier transcript, notes and status', async () => {
  const { db, id } = meeting();
  await run(db, id, [line('one'), line('two'), line('three')], failure(1));
  const before = db.getSummary(id).created_at;
  for (const [utterances, failures] of [[[line('one')], failure(2)], [[], failure(3)]]) {
    const err = await run(db, id, utterances, failures).catch((e) => e);
    assert.match(err.userMessage, /earlier transcript was kept/);
    assert.deepEqual(db.listUtterances(id).map((u) => u.text), ['one', 'two', 'three']);
    assert.equal(db.getMeeting(id).status, 'done');
    assert.equal(db.getMeeting(id).transcription_failures, 1);
    assert.equal(db.getSummary(id).created_at, before);
  }
  await run(db, id, [line('all')], failure(1));
  assert.deepEqual(db.listUtterances(id).map((u) => u.text), ['all'], 'as good as before is accepted');
});

test('a retry that fails as a whole does not turn finished notes into a failed meeting', async () => {
  const { db, id } = meeting();
  await run(db, id, spoken, failure(1));
  await assert.rejects(processMeeting(db, id, {
    tracks: [{}], cfg: { summarizerProvider: 'fake' }, summarizer: new FakeSummarizer(),
    transcribe: async () => { throw new Error('sidecar down'); },
  }), /sidecar down/);
  assert.equal(db.getMeeting(id).status, 'done');
});

test('a retry ignores empty audio files left by a crash', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'parley-empty-'));
  try {
    const { db, id } = meeting('transcription_failed');
    setGuildConfig(db, 'g', { summarizerProvider: 'fake' });
    const audio = join(dir, 'audio', String(id));
    mkdirSync(audio, { recursive: true });
    writeFileSync(join(audio, 'u1_1000.pcm'), '');
    assert.equal(retryPlan(db, id, { dataDir: dir }).action, 'none', 'nothing but empty files: nothing to retry');
    writeFileSync(join(audio, 'u2_2000.pcm'), Buffer.alloc(6400));
    const plan = retryPlan(db, id, { dataDir: dir });
    assert.ok(retryEligible(plan.meeting, plan));
    const seen = [];
    await retryMeeting(db, id, { dataDir: dir, transcribe: async (tracks) => { seen.push(...tracks.map((t) => t.userId)); return { utterances: spoken, failures: [] }; } });
    assert.deepEqual(seen, ['u2']);
    assert.equal(db.getMeeting(id).transcription_complete, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('"Update journal" without a usable summarizer rejects and is recorded on the campaign', async () => {
  const { db } = meeting('done');
  const campaignId = db.createCampaign({ guildId: 'g', name: 'C' });
  let promise;
  assert.doesNotThrow(() => { promise = catchUpJournal(db, campaignId, { cfg: { summarizerProvider: 'gemini' }, env }); });
  await assert.rejects(promise, /GEMINI_API_KEY/);
  assert.equal(db.getCampaign(campaignId).journal_status, 'error');
});
