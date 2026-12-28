// How long the audio of failed and unreviewed meetings stays on disk.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/store/db.js';
import { sweepAudio } from '../src/store/reconcile.js';
import { failedAudioExpiresAt } from '../src/store/failed-audio.js';
import { withMeetingProgress } from '../src/pipeline/progress.js';

const DAY = 86_400_000;
const NOW = Date.parse('2026-06-01T00:00:00.000Z');
const quiet = { log() {}, warn() {} };
const at = (ms) => new Date(ms).toISOString();

const setStatusTime = (db, id, ms) => db.sql.prepare('UPDATE meetings SET status_at = ? WHERE id = ?').run(at(ms), id);

function setup(t, { firstStart = NOW - 400 * DAY } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'parley-failed-audio-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = openDb(':memory:');
  failedAudioExpiresAt(db, { status: 'done' }, { days: 30, now: firstStart }); // the first start with this rule
  const add = (status, endedDaysAgo) => {
    const ended = NOW - endedDaysAgo * DAY;
    const id = db.createMeeting({ guildId: 'g', channelId: 'c', channelName: 'x', startedAt: at(ended - 3_600_000) });
    db.setMeetingStatus(id, status, status === 'recording' ? null : at(ended));
    setStatusTime(db, id, ended);
    mkdirSync(join(dir, String(id)));
    writeFileSync(join(dir, String(id), '1_1.pcm'), 'x');
    return id;
  };
  const kept = (id) => existsSync(join(dir, String(id)));
  const sweep = (options = {}) => sweepAudio(db, dir, { log: quiet, failedRetentionDays: 30, now: NOW, ...options });
  return { db, add, kept, sweep };
}

test('audio of a failed or unreviewed meeting goes after the window, and not before', async (t) => {
  const { add, kept, sweep } = setup(t);
  for (const status of ['speaker_review', 'transcription_failed', 'summary_failed']) {
    const [old, recent] = [add(status, 31), add(status, 29)];
    await sweep();
    assert.deepEqual([kept(old), kept(recent)], [false, true], status);
  }
});

test('a meeting that is being recorded or processed is never touched', async (t) => {
  const { add, kept, sweep } = setup(t);
  const ids = [add('recording', 400), add('processing', 400), add('transcription_failed', 400)];
  await withMeetingProgress(ids[2], null, () => sweep()); // a retry is running
  assert.deepEqual(ids.map(kept), [true, true, true]);
});

test('0 keeps this audio for good', async (t) => {
  const { db, add, kept, sweep } = setup(t);
  const id = add('transcription_failed', 400);
  await sweep({ failedRetentionDays: 0 });
  assert.ok(kept(id));
  assert.equal(failedAudioExpiresAt(db, db.getMeeting(id), { days: 0, now: NOW }), null);
});

test('after an upgrade, old meetings get the full window from the first start on', async (t) => {
  const { db, add, kept, sweep } = setup(t, { firstStart: NOW });
  const id = add('transcription_failed', 400);
  await sweep();
  assert.ok(kept(id));
  assert.equal(failedAudioExpiresAt(db, db.getMeeting(id), { days: 30, now: NOW + 5 * DAY }), at(NOW + 30 * DAY));
  await sweep({ now: NOW + 31 * DAY });
  assert.ok(!kept(id));
});

test('the window starts when a meeting fails, not when it was held', async (t) => {
  const { db, add, kept, sweep } = setup(t);
  const ids = [add('done', 400), add('done', 400)];
  db.setMeetingStatus(ids[0], 'summary_failed'); // a merge or retry of an old meeting
  db.replaceUtterances(ids[1], [], { complete: true, sharedSpeakers: new Map([['shared-1', 'Voice 1']]) });
  assert.deepEqual(ids.map((id) => db.getMeeting(id).status), ['summary_failed', 'speaker_review']);
  await sweep({ now: Date.now() + 29 * DAY });
  assert.deepEqual(ids.map(kept), [true, true]);
  await sweep({ now: Date.now() + 31 * DAY });
  assert.deepEqual(ids.map(kept), [false, false]);
});

test('a recording that was kept on purpose stays as long as other kept recordings', async (t) => {
  const { db, add, kept, sweep } = setup(t);
  const id = add('summary_failed', 100);
  db.setAudioRetained(id, true);
  await sweep({ retentionDays: 0 });
  assert.ok(kept(id), 'AUDIO_RETENTION_DAYS=0 keeps recordings for good');
  assert.equal(failedAudioExpiresAt(db, db.getMeeting(id), { days: 30, keptDays: 0, now: NOW }), null);
  await sweep({ retentionDays: 120 });
  assert.ok(kept(id));
  await sweep({ retentionDays: 90 });
  assert.ok(!kept(id));
});
