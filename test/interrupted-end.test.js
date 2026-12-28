// A recording cut off by a crash has no stored end. It must be the time the
// audio stopped, never the time of a later start or retry.
import { config } from '../src/config/env.js';
config.autoExport = false;
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/store/db.js';
import { reconcileOnBoot } from '../src/store/reconcile.js';
import { retryMeeting } from '../src/pipeline/retry.js';

const START = '2026-01-01T10:00:00.000Z';
const startMs = Date.parse(START);
const quiet = { warn() {}, log() {} };

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'parley-end-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = openDb(':memory:');
  db.sql.prepare(`INSERT INTO guild_config (guild_id, summarizer_provider) VALUES ('g', 'fake')`).run();
  const id = Number(db.createMeeting({ guildId: 'g', channelId: 'c', channelName: 'Voice', startedAt: START }));
  const addTurn = (offsetMs, seconds) => {
    mkdirSync(join(dir, 'audio', String(id)), { recursive: true });
    writeFileSync(join(dir, 'audio', String(id), `u1_${startMs + offsetMs}.pcm`), Buffer.alloc(seconds * 32_000));
  };
  return { db, dir, id, addTurn, boot: () => reconcileOnBoot(db, join(dir, 'audio'), { log: quiet }) };
}

test('an interrupted recording ends where its last audio ends, also after a retry', async (t) => {
  const { db, dir, id, addTurn, boot } = setup(t);
  addTurn(0, 5);
  addTurn(60_000, 2);
  addTurn(90_000, 0); // the file the crash left empty
  await boot();
  const expected = new Date(startMs + 62_000).toISOString();
  assert.equal(db.getMeeting(id).ended_at, expected);
  const result = await retryMeeting(db, id, { dataDir: dir, transcribe: async (tracks) => ({
    utterances: tracks.map((x) => ({ userId: x.userId, displayName: x.displayName, startMs: x.startMs, endMs: x.startMs + 500, text: 'hi' })),
    failures: [],
  }) });
  assert.equal(result.status, 'done');
  assert.equal(db.getMeeting(id).ended_at, expected);
});

test('without audio the last stored line counts, and without lines the start', async (t) => {
  const withLine = setup(t);
  withLine.db.addUtterance({ meetingId: withLine.id, userId: 'u1', displayName: 'A', startMs, endMs: startMs + 7_000, text: 'hi' });
  await withLine.boot();
  assert.equal(withLine.db.getMeeting(withLine.id).ended_at, new Date(startMs + 7_000).toISOString());
  const empty = setup(t);
  await empty.boot();
  assert.equal(empty.db.getMeeting(empty.id).ended_at, START);
});

test('the end stored at a normal stop is kept', async (t) => {
  const { db, id, addTurn, boot } = setup(t);
  addTurn(0, 5);
  const stoppedAt = '2026-01-01T10:30:00.000Z';
  db.setMeetingStatus(id, 'processing', stoppedAt);
  await boot();
  assert.equal(db.getMeeting(id).ended_at, stoppedAt);
});

test('a meeting that already failed without an end gets the end of its transcript when it is retried', async (t) => {
  const { db, dir, id } = setup(t);
  db.replaceUtterances(id, [{ userId: 'u1', displayName: 'A', startMs, endMs: startMs + 9_000, text: 'hi' }], { complete: true });
  db.setMeetingStatus(id, 'summary_failed');
  assert.equal((await retryMeeting(db, id, { dataDir: dir })).status, 'done');
  assert.equal(db.getMeeting(id).ended_at, new Date(startMs + 9_000).toISOString());
});
