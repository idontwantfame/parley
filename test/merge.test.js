// Merging meetings over HTTP: which ones are refused, and what the combined
// meeting looks like afterwards, also when its new summary fails.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/store/db.js';
import { apiRouter } from '../src/web/api.js';
import { config as env } from '../src/config/env.js';
import { retryPlan } from '../src/pipeline/retry.js';
import { reconcileOnBoot } from '../src/store/reconcile.js';

const at = (time) => `2026-03-04T${time}:00.000Z`;

async function setup(t, { summarizer = 'fake' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'parley-merge-'));
  const previous = { dataDir: env.dataDir, exportDir: env.exportDir };
  Object.assign(env, { dataDir: dir, exportDir: join(dir, 'exports') });
  const db = openDb(':memory:');
  db.sql.prepare(`INSERT INTO guild_config (guild_id, summarizer_provider) VALUES ('g', ?)`).run(summarizer);
  const app = express().use(express.json()).use('/api', apiRouter({ db }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => { server.close(); Object.assign(env, previous); rmSync(dir, { recursive: true, force: true }); });
  const merge = async (target, ...sourceIds) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/meetings/${target}/merge`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sourceIds }),
    });
    return { status: res.status, body: await res.json() };
  };
  return { db, dir, merge };
}

function meeting(db, { from, to, status = 'done', text = 'hello', complete = true, failures = complete ? 0 : null }) {
  const id = Number(db.createMeeting({ guildId: 'g', channelId: 'c', channelName: 'Voice', startedAt: at(from) }));
  const startMs = Date.parse(at(from));
  db.replaceUtterances(id, [{ userId: 'u1', displayName: 'Alice', startMs, endMs: startMs + 1000, text }], { complete, failures });
  db.setMeetingStatus(id, status, to ? at(to) : null);
  return id;
}

function addPcm(dir, id) {
  mkdirSync(join(dir, 'audio', String(id)), { recursive: true });
  writeFileSync(join(dir, 'audio', String(id), 'u1_1000.pcm'), Buffer.alloc(64));
}

test('the merged meeting spans all its parts, whichever one is the target', async (t) => {
  const { db, merge } = await setup(t);
  const early = meeting(db, { from: '10:00', to: '11:00' });
  const late = meeting(db, { from: '12:00', to: '13:00' });
  assert.equal((await merge(late, early)).status, 200);
  const merged = db.getMeeting(late);
  assert.deepEqual([merged.started_at, merged.ended_at, merged.status], [at('10:00'), at('13:00'), 'done']);
});

test('a failed meeting is done once its merged transcript has a new summary', async (t) => {
  const { db, merge } = await setup(t);
  const target = meeting(db, { from: '10:00', to: '11:00', status: 'summary_failed' });
  const source = meeting(db, { from: '12:00', to: '13:00' });
  assert.equal((await merge(target, source)).status, 200);
  assert.equal(db.getMeeting(target).status, 'done');
  assert.ok(db.getSummary(target));
});

test('without a new summary the merged meeting is shown as failed and Retry keeps every line', async (t) => {
  const { db, dir, merge } = await setup(t, { summarizer: 'gemini' }); // no API key
  const target = meeting(db, { from: '10:00', to: '11:00' });
  db.sql.prepare('UPDATE meetings SET transcription_complete = NULL').run(); // from before completeness was stored
  const source = meeting(db, { from: '12:00', to: '13:00' });
  addPcm(dir, target);
  const { status, body } = await merge(target, source);
  assert.equal(status, 502);
  assert.match(body.error, /GEMINI_API_KEY/);
  assert.deepEqual(body.merged, [source]);
  assert.equal(db.getMeeting(target).status, 'summary_failed');
  // The target's own audio covers only half of the merged transcript.
  assert.equal(retryPlan(db, target, { dataDir: dir }).action, 'resummarize');
});

test('a crash while the merged meeting is summarized leaves it retryable, not "done" with old notes', async (t) => {
  const { db, dir } = await setup(t);
  const target = meeting(db, { from: '10:00', to: '11:00' });
  const source = meeting(db, { from: '12:00', to: '13:00' });
  db.mergeMeetings(target, [source]);
  await reconcileOnBoot(db, join(dir, 'audio'), { log: { warn() {}, log() {} } });
  assert.equal(db.getMeeting(target).status, 'transcription_failed');
  assert.deepEqual([retryPlan(db, target, { dataDir: dir }).ok, retryPlan(db, target, { dataDir: dir }).action], [true, 'resummarize']);
});

test('what is missing from the parts is still reported for the merged meeting', async (t) => {
  const { db, merge } = await setup(t);
  const target = meeting(db, { from: '10:00', to: '11:00' });
  const source = meeting(db, { from: '12:00', to: '13:00', complete: false, failures: 2 });
  db.setLostTurns(target, 1);
  db.setLostTurns(source, 3);
  assert.equal((await merge(target, source)).status, 200);
  const merged = db.getMeeting(target);
  assert.deepEqual([merged.lost_turns, merged.transcription_failures, merged.transcription_complete], [4, 2, 0]);
});

test('a meeting whose speakers still need names cannot be merged, as target or source', async (t) => {
  const { db, dir, merge } = await setup(t);
  const review = meeting(db, { from: '10:00', to: '11:00', status: 'speaker_review' });
  const other = meeting(db, { from: '12:00', to: '13:00' });
  addPcm(dir, review);
  for (const [target, source] of [[other, review], [review, other]]) {
    const { status, body } = await merge(target, source);
    assert.equal(status, 409);
    assert.match(body.error, /name the speakers/i);
  }
  assert.equal(db.getMeeting(review).status, 'speaker_review');
  assert.ok(existsSync(join(dir, 'audio', String(review))));
});

test('sessions that are in the campaign journal cannot be merged with ones that are not', async (t) => {
  const { db, merge } = await setup(t);
  const campaignId = db.createCampaign({ guildId: 'g', name: 'C' });
  const folded = meeting(db, { from: '10:00', to: '11:00' });
  const pending = meeting(db, { from: '12:00', to: '13:00' });
  for (const id of [folded, pending]) db.setMeetingCampaign(id, campaignId);
  db.markJournaled(folded);
  for (const [target, source] of [[folded, pending], [pending, folded]]) {
    const { status, body } = await merge(target, source);
    assert.equal(status, 409);
    assert.match(body.error, /journal/i);
  }
  db.markJournaled(pending);
  assert.equal((await merge(folded, pending)).status, 200);
  assert.ok(db.getMeeting(folded).journaled_at);
});

test('deleting a meeting also deletes the names given to its voices, before and after a merge', async (t) => {
  const { db, merge } = await setup(t);
  const names = () => db.sql.prepare('SELECT user_id FROM speaker_names ORDER BY user_id').all().map((r) => r.user_id);
  const withVoice = (from, voice) => {
    const id = meeting(db, { from });
    const userId = voice.replace('<id>', id);
    db.addUtterance({ meetingId: id, userId, displayName: 'Speaker 1', startMs: 1, endMs: 2, text: 'hi' });
    db.setSpeakerName('g', userId, 'Dana');
    return id;
  };
  db.setSpeakerName('g', '123456789012345678', 'Alice'); // a Discord account keeps its name
  const single = withVoice('09:00', 'shared-<id>-42-0');
  db.deleteMeeting(single);
  assert.deepEqual(names(), ['123456789012345678']);

  const target = withVoice('10:00', 'import-<id>-1');
  const source = withVoice('12:00', 'shared-<id>-42-0');
  assert.equal((await merge(target, source)).status, 200);
  assert.equal(names().length, 3, 'the merged lines still use both names');
  db.deleteMeeting(target);
  assert.deepEqual(names(), ['123456789012345678']);
});
