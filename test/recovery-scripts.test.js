// The two recovery scripts, run as an operator runs them: as processes, on a
// data folder of their own, with a local stand-in for the sidecar.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/store/db.js';
import { setGuildConfig } from '../src/store/config.js';

const START = Date.parse('2026-03-01T09:00:00.000Z');
let sidecar;
let sttUrl;

before(async () => {
  sidecar = createServer((req, res) => {
    req.resume().on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ segments: [{ start: 0, end: 1, text: 'We ship on Friday.' }] }));
    });
  }).listen(0, '127.0.0.1');
  await once(sidecar, 'listening');
  sttUrl = `http://127.0.0.1:${sidecar.address().port}`;
});
after(() => sidecar.close());

// A meeting in `status`, with a stored transcript and/or audio on disk.
function setup(t, { status, transcript = false, audio = false, complete = null }) {
  const dir = mkdtempSync(join(tmpdir(), 'parley-recovery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = openDb(join(dir, 'meetings.db'));
  setGuildConfig(db, 'g', { summarizerProvider: 'fake', sttProvider: 'sidecar' });
  const id = db.createMeeting({ guildId: 'g', channelId: 'c', channelName: 'general', startedAt: new Date(START).toISOString() });
  db.addAttendee(id, '100', 'Alice');
  if (transcript) {
    db.replaceUtterances(id, [{ userId: '100', displayName: 'Alice', startMs: START, endMs: START + 1000, text: 'Hello.' }], { complete: complete ?? true });
  }
  const audioDir = join(dir, 'audio', String(id));
  if (audio) {
    mkdirSync(audioDir, { recursive: true });
    writeFileSync(join(audioDir, `100_${START}.pcm`), Buffer.alloc(32_000, 1));
  }
  db.setMeetingStatus(id, status);
  const before = JSON.stringify(db.getMeeting(id));
  db.sql.close();
  const run = (script) => new Promise((resolve) => {
    execFile(process.execPath, [fileURLToPath(new URL(`../scripts/${script}-meeting.mjs`, import.meta.url)), String(id)], {
      cwd: dir, env: { ...process.env, DATA_DIR: dir, EXPORT_DIR: join(dir, 'exports'), PARLEY_ENV_FILE: join(dir, '.env'), STT_URL: sttUrl },
    }, (err, stdout, stderr) => {
      const after_ = openDb(join(dir, 'meetings.db'));
      const state = { code: err?.code ?? 0, output: stdout + stderr, meeting: after_.getMeeting(id),
        summary: after_.getSummary(id), todos: after_.listTodos('g'), lines: after_.listUtterances(id).map((u) => u.text) };
      after_.sql.close();
      resolve({ ...state, untouched: JSON.stringify(state.meeting) === before && !state.summary });
    });
  });
  return { run, audioDir };
}

for (const [status, reason] of [['recording', /still being recorded/], ['processing', /start it once/], ['speaker_review', /name them/]]) {
  test(`both scripts leave a meeting in ${status} alone`, async (t) => {
    const { run, audioDir } = setup(t, { status, transcript: status === 'speaker_review', audio: true });
    for (const result of await Promise.all([run('retranscribe'), run('reprocess')])) {
      assert.equal(result.code, 1, result.output);
      assert.match(result.output, reason);
      assert.ok(result.untouched, result.output);
      assert.ok(existsSync(join(audioDir, `100_${START}.pcm`)));
    }
  });
}

test('retranscribe turns saved audio into a transcript, notes and action items', async (t) => {
  const { run } = setup(t, { status: 'transcription_failed', audio: true });
  const result = await run('retranscribe');
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /TL;DR: Fake summary\./);
  assert.equal(result.meeting.status, 'done');
  assert.deepEqual(result.lines, ['We ship on Friday.']);
  assert.equal(result.todos.length, 1);
});

test('reprocess gives the same result as the dashboard: notes with action items', async (t) => {
  for (const status of ['summary_failed', 'done']) {
    const result = await setup(t, { status, transcript: true }).run('reprocess');
    assert.equal(result.code, 0, result.output);
    assert.equal(result.meeting.status, 'done');
    assert.equal(result.summary.notes.tldr, 'Fake summary.');
    assert.equal(result.todos.length, 1);
  }
});

test('each script names the other when that is the right one', async (t) => {
  const failed = setup(t, { status: 'transcription_failed', audio: true });
  const complete = setup(t, { status: 'done', transcript: true });
  const [wrongReprocess, wrongRetranscribe] = await Promise.all([failed.run('reprocess'), complete.run('retranscribe')]);
  assert.match(wrongReprocess.output, /retranscribe-meeting\.mjs/);
  assert.match(wrongRetranscribe.output, /reprocess-meeting\.mjs/);
  assert.ok(wrongReprocess.untouched && wrongRetranscribe.untouched);
  assert.deepEqual([wrongReprocess.code, wrongRetranscribe.code], [1, 1]);
});

test('without transcript and audio the reason is given', async (t) => {
  const result = await setup(t, { status: 'transcription_failed' }).run('retranscribe');
  assert.equal(result.code, 1);
  assert.match(result.output, /cannot be retried/);
});
