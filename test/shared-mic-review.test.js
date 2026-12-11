import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import { config } from '../src/config/env.js';
import { ollamaNdjson } from './helpers/ollama-stream.js';
import { openDb } from '../src/store/db.js';
import { getGuildConfig, setGuildConfig } from '../src/store/config.js';
import { reconcileOnBoot } from '../src/store/reconcile.js';
import { processMeeting } from '../src/pipeline/orchestrator.js';
import { transcribeTracks } from '../src/pipeline/transcribe.js';
import { canDiscardAudio } from '../src/voice/recording-archive.js';
import { pcmName } from '../src/voice/audio.js';
import { apiRouter } from '../src/web/api.js';
import { speakerReviewNotice } from '../src/delivery/post.js';

async function start(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

test('shared mic turns are diarized together, then approved names reach Ollama', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'parley-shared-review-'));
  const original = { dataDir: config.dataDir, ollama: config.ollama, autoExport: config.autoExport };
  let db;
  t.after(async () => {
    Object.assign(config, original);
    db?.sql.close();
    await rm(dir, { recursive: true, force: true });
  });
  const prompts = [];
  const ollama = createServer(async (req, res) => {
    const body = [];
    for await (const data of req) body.push(data);
    prompts.push(JSON.parse(Buffer.concat(body)).messages[0].content);
    res.setHeader('content-type', 'application/x-ndjson');
    res.end(ollamaNdjson({ message: { content: JSON.stringify({
      tldr: 'Notes', topics: [], decisions: [], openQuestions: [], actionItems: [],
    }) } }));
  });
  t.after(() => ollama.close());
  config.ollama = { url: await start(ollama) };
  config.dataDir = dir;
  config.autoExport = false;

  const dbPath = join(dir, 'meetings.db');
  db = openDb(dbPath);
  const micId = '100000000000000001';
  const soloId = '100000000000000002';
  const id = db.createMeeting({ guildId: 'g1', channelId: 'c1', channelName: 'Game', startedAt: new Date(10000).toISOString() });
  db.addAttendee(id, micId, 'pitnokit');
  db.addAttendee(id, soloId, 'Valentin');
  setGuildConfig(db, 'g1', { sharedMicUserIds: [micId], language: 'pl', summarizerProvider: 'ollama', summarizerModel: 'test' });
  const audioRoot = join(dir, 'audio');
  const audioDir = join(audioRoot, String(id));
  await mkdir(audioDir, { recursive: true });
  const tracks = [];
  for (const [userId, displayName, startMs] of [[micId, 'pitnokit', 10000], [soloId, 'Valentin', 11000], [micId, 'pitnokit', 12000]]) {
    const pcmPath = join(audioDir, pcmName(userId, startMs));
    await writeFile(pcmPath, Buffer.alloc(3200, 1));
    tracks.push({ userId, displayName, startMs, pcmPath });
  }
  let sharedRequests = 0;
  const result = await processMeeting(db, id, {
    tracks, cfg: getGuildConfig(db, 'g1'),
    transcribe: (audio, cfg) => transcribeTracks(audio, cfg, {
      meetingId: id,
      stt: async () => ({ text: 'Dobrze' }),
      sttDeps: { fetchImpl: async (_url, request) => {
        sharedRequests++;
        assert.equal(request.body.get('language'), 'pl');
        assert.equal(request.body.get('diarize'), 'true');
        // The two 100 ms turns are joined with a 1 s pause, not the 2 s between them.
        assert.equal(request.body.get('file').size, 44 + 3200 + 32_000 + 3200);
        return Response.json({ segments: [
          { speaker: 'SPEAKER_12', start: 0, end: 0.09, text: 'Otwieram drzwi' },
          { speaker: 'SPEAKER_43', start: 1.1, end: 1.15, text: 'Wchodzę' },
          { speaker: 'SPEAKER_12', start: 1.15, end: 1.19, text: 'Czekaj' },
        ] });
      } },
    }),
  });
  assert.equal(sharedRequests, 1);
  assert.equal(result.reviewPending, true);
  assert.equal(canDiscardAudio(result, db.getMeeting(id)), false);
  assert.equal(db.getMeeting(id).status, 'speaker_review');
  assert.equal(prompts.length, 0);
  const speakers = db.listUtterances(id);
  assert.equal(speakers[0].display_name, 'pitnokit · Speaker 1');
  assert.equal(speakers[1].display_name, 'Valentin');
  assert.equal(speakers[3].user_id, speakers[0].user_id);
  assert.equal(speakers[2].start_ms, 12000);

  // Restart during the review and continue with the same labels and audio.
  db.sql.close();
  db = openDb(dbPath);
  await reconcileOnBoot(db, audioRoot);
  assert.equal(db.getMeeting(id).status, 'speaker_review');
  assert.equal(existsSync(tracks[0].pcmPath), true);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (req.get('x-viewer')) {
      req.authResolved = true;
      req.user = { id: 2, isAdmin: false };
    }
    next();
  });
  app.use('/api', apiRouter({ db }));
  const server = createServer(app);
  t.after(() => server.close());
  const base = await start(server);
  const meetingUrl = `${base}/api/meetings/${id}`;
  const bundle = await (await fetch(meetingUrl)).json();
  assert.equal(bundle.hasAudio, true);
  assert.equal(bundle.audioOriginMs, 10000);
  const viewer = await fetch(`${meetingUrl}/audio`, { headers: { 'x-viewer': '1' } });
  assert.equal(viewer.status, 404);
  const sample = await fetch(`${meetingUrl}/audio?inline=1`, { headers: { Range: 'bytes=0-43' } });
  assert.equal(sample.status, 206);
  assert.match(Buffer.from(await sample.arrayBuffer()).toString('ascii', 0, 4), /^RIFF$/);
  const approve = (names, headers) => fetch(`${meetingUrl}/speaker-review`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ names }),
  });
  assert.equal((await approve({}, { 'x-viewer': '1' })).status, 403);
  assert.equal((await approve({ [soloId]: 'Wrong' })).status, 400);
  assert.equal((await approve({ [speakers[0].user_id]: 'Paweł', [speakers[2].user_id]: 'Kamil' })).status, 202);
  assert.equal((await approve({})).status, 409);
  const deadline = Date.now() + 5000;
  while ((db.getMeeting(id).status !== 'done' || existsSync(audioDir)) && Date.now() < deadline) await delay(10);
  assert.equal(db.getMeeting(id).status, 'done');
  assert.equal(db.getSummary(id).notes.tldr, 'Notes');
  assert.equal(existsSync(audioDir), false, 'review audio is removed when Keep recordings is off');
  assert.deepEqual(db.listUtterances(id).map((line) => line.display_name), ['Paweł', 'Valentin', 'Kamil', 'Paweł']);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Paweł: Otwieram drzwi.+Valentin: Dobrze.+Kamil: Wchodzę.+Paweł: Czekaj/s);

  // A name chosen in the review can still be corrected afterwards.
  const rename = await fetch(`${base}/api/guilds/g1/speaker-names/${speakers[2].user_id}`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Kamil N.' }),
  });
  assert.equal(rename.status, 200);
  assert.equal(db.listUtterances(id)[2].display_name, 'Kamil N.');
});

test('joined shared-mic turns map line times back onto the meeting timeline', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'parley-shared-gap-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const micId = '100000000000000001';
  const soloMicId = '100000000000000003';
  const tracks = [];
  // Two turns of one shared account (out of order on purpose) and one turn of another.
  for (const [userId, startMs] of [[micId, 50_000], [micId, 10_000], [soloMicId, 70_000]]) {
    const pcmPath = join(dir, pcmName(userId, startMs));
    await writeFile(pcmPath, Buffer.alloc(3200, 1)); // 100 ms each
    tracks.push({ userId, displayName: 'table', startMs, pcmPath });
  }
  // Joined file: 10 000 at 0–0.1 s, a 1 s pause, 50 000 at 1.1–1.2 s.
  const joined = { segments: [
    { speaker: 'A', start: 0.02, end: 0.5, text: 'Into the pause' },
    { speaker: 'A', start: 0.05, end: 1.15, text: 'Across both turns' },
    { speaker: 'B', start: 1.15, end: 9, text: 'Past the end' },
  ] };
  const single = { segments: [{ speaker: 'C', start: 0.01, end: 0.04, text: 'Only turn' }] };
  const { utterances, failures } = await transcribeTracks(tracks, { sharedMicUserIds: [micId, soloMicId] }, {
    meetingId: 7,
    stt: async () => assert.fail('a shared mic is not transcribed per turn'),
    diarize: async (path) => (path.endsWith('.pcm') ? single : joined),
  });
  assert.deepEqual(failures, []);
  assert.deepEqual(utterances.map(({ userId, startMs, endMs }) => ({ userId, startMs, endMs })), [
    { userId: `shared-7-${micId}-1`, startMs: 10_020, endMs: 10_100 },
    { userId: `shared-7-${micId}-1`, startMs: 10_050, endMs: 50_050 },
    { userId: `shared-7-${micId}-2`, startMs: 50_050, endMs: 50_100 },
    { userId: `shared-7-${soloMicId}-1`, startMs: 70_010, endMs: 70_040 },
  ]);
});

test('turning on a shared mic needs speaker detection on the sidecar; turning it off never does', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.sql.close());
  const micId = '100000000000000001';
  // Cloud transcription, so the managed sidecar is only needed for a shared mic.
  setGuildConfig(db, 'g1', { sttProvider: 'openai' });
  let capability = { available: true, speakerDetection: false, reason: 'Set HF_TOKEN on the sidecar.' };
  const calls = [];
  const sidecar = {
    managed: () => true, status: () => ({}),
    start: async () => { calls.push('start'); }, stop: async () => { calls.push('stop'); },
  };
  const app = express();
  app.use(express.json());
  app.use('/api', apiRouter({ db, sidecar, imports: { capability: async () => capability } }));
  const server = createServer(app);
  t.after(() => server.close());
  const base = await start(server);
  const patch = (sharedMicUserIds) => fetch(`${base}/api/guilds/g1/config`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sharedMicUserIds }),
  });

  const refused = await patch([micId]);
  assert.equal(refused.status, 400);
  assert.match((await refused.json()).error, /need speaker detection.+Set HF_TOKEN/);
  assert.deepEqual(getGuildConfig(db, 'g1').sharedMicUserIds, []);
  assert.deepEqual(calls, ['start', 'stop'], 'a sidecar started only to be asked is stopped again');

  capability = { available: true, speakerDetection: true, reason: null };
  assert.equal((await patch([micId])).status, 200);
  assert.deepEqual(getGuildConfig(db, 'g1').sharedMicUserIds, [micId]);

  capability = { available: false, speakerDetection: false, reason: 'Sidecar is down.' };
  assert.equal((await patch([])).status, 200);
  assert.deepEqual(getGuildConfig(db, 'g1').sharedMicUserIds, []);
});

test('the Discord notice for a speaker review links the meeting when a dashboard URL is set', () => {
  assert.equal(speakerReviewNotice(12, ''),
    '🎙️ Meeting 12 is transcribed. An admin needs to name the voices on the shared microphone in Parley before the notes are posted.');
  assert.match(speakerReviewNotice(12, 'https://parley.example/'), /posted\.\nhttps:\/\/parley\.example\/meetings\/12$/);
});
