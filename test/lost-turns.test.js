// Speech that could not be recorded must never look like silence: not in the
// track registry, not in the pipeline, and not to the people in the channel.
import { config } from '../src/config/env.js';
config.autoExport = false;
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { openDb } from '../src/store/db.js';
import { setGuildConfig } from '../src/store/config.js';
import { TrackRegistry, attachCapture, openTrack } from '../src/voice/capture.js';
import { MeetingManager } from '../src/voice/meeting-manager.js';
import { createFinalizer } from '../src/pipeline/finalize.js';
import { retryMeeting } from '../src/pipeline/retry.js';
import { FakeSummarizer } from '../src/adapters/summarizer/fake.js';

const quietLog = { warn() {}, error() {}, log() {} };
const FRAME = Buffer.alloc(640, 1);

// Record one meeting through the real capture, manager and finalizer. `turns`
// is a list of user ids that speak one after the other.
async function record({ turns, createDecoder = () => new PassThrough(), breakFolder = () => {}, packets = 5 }) {
  const root = mkdtempSync(join(tmpdir(), 'parley-lost-'));
  const db = openDb(':memory:');
  setGuildConfig(db, 'g', { keepAudio: false });
  const speaking = new EventEmitter();
  const connection = { receiver: { speaking, subscribe: () => {
    const opus = new Readable({ objectMode: true, read() {} });
    for (let i = 0; i < packets; i++) opus.push(FRAME);
    return opus;
  } } };
  const names = { u1: 'Alice', u2: 'Bob', u3: 'Cleo' };
  const guild = { members: { cache: { get: (id) => (names[id] ? { displayName: names[id], user: { bot: false } } : undefined) } } };
  const notices = [];
  const posts = [];
  const warnings = [];
  const manager = new MeetingManager({
    db, audioRoot: root,
    startCapture: ({ meetingId, audioDir }) => {
      const registry = new TrackRegistry();
      const { stopAll } = attachCapture({
        connection, guild, audioDir, registry, meetingId, log: quietLog, createDecoder,
        onBroken: (reason) => warnings.push(reason),
      });
      return { registry, stopAll };
    },
    finalize: createFinalizer({
      db,
      post: async (post) => { posts.push(post); },
      notify: async (channelId, text) => { notices.push([channelId, text]); },
      pipeline: {
        summarizer: new FakeSummarizer(),
        transcribe: async (tracks) => ({
          utterances: tracks.map((t) => ({ userId: t.userId, displayName: t.displayName, startMs: t.startMs, endMs: t.startMs + 100, text: 'hello' })),
          failures: [],
        }),
      },
    }),
  });
  const id = manager.start({ guildId: 'g', channelId: 'c', channelName: 'General', connection, guild, attendees: [] });
  const audioDir = join(root, String(id));
  breakFolder(audioDir);
  for (const userId of turns) speaking.emit('start', userId);
  const { done } = await manager.stop('g', 'c');
  await done;
  return { db, id, root, audioDir, notices, posts, warnings, meeting: db.getMeeting(id), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const deleteFolder = (dir) => rmSync(dir, { recursive: true, force: true });
const brokenDecoder = () => { throw new Error('Cannot find module opus.node'); };

for (const [name, setup] of [
  ['the audio folder cannot be written', { breakFolder: deleteFolder }],
  ['the decoder does not load', { createDecoder: brokenDecoder }],
]) {
  test(`a meeting is kept and reported as failed when ${name}`, async () => {
    const run = await record({ turns: ['u1', 'u2', 'u3'], ...setup });
    try {
      assert.ok(run.meeting, 'the meeting must not be deleted as if nobody had spoken');
      assert.equal(run.meeting.status, 'transcription_failed');
      assert.equal(run.meeting.lost_turns, 3);
      assert.equal(run.notices.length, 1);
      assert.match(run.notices[0][1], /3 speaking turns could not be recorded/);
      assert.equal(run.warnings.length, 1, 'the channel is warned once, while people can still react');
      assert.deepEqual(run.posts, []);
    } finally { run.cleanup(); }
  });
}

test('a partly recorded meeting is finished, and says how many turns are missing', async () => {
  let decoders = 0;
  const run = await record({ turns: ['u1', 'u2'], createDecoder: () => (++decoders === 2 ? brokenDecoder() : new PassThrough()) });
  try {
    assert.equal(run.meeting.status, 'done');
    assert.equal(run.meeting.lost_turns, 1);
    assert.equal(run.db.listUtterances(run.id).length, 1);
    assert.equal(run.posts[0].meeting.lost_turns, 1, 'the post gets the current meeting row');
  } finally { run.cleanup(); }
});

test('a meeting in which really nobody spoke is still dropped', async () => {
  for (const setup of [{ turns: [] }, { turns: ['u1'], packets: 0 }]) {
    const run = await record(setup);
    try {
      assert.equal(run.meeting, undefined);
      assert.equal(existsSync(run.audioDir), false);
      assert.deepEqual(run.notices, []);
      assert.deepEqual(run.warnings, []);
    } finally { run.cleanup(); }
  }
});

test('the loss is remembered across a retry', async () => {
  const db = openDb(':memory:');
  const id = db.createMeeting({ guildId: 'g', channelId: 'c', channelName: 'x', startedAt: '2026-01-01T10:00:00Z' });
  db.setLostTurns(id, 2);
  db.setMeetingStatus(id, 'transcription_failed');
  const result = await retryMeeting(db, id, { dataDir: '/nonexistent' });
  assert.equal(result.ok, false);
  assert.equal(db.getMeeting(id).lost_turns, 2);
});

// ── openTrack: a turn that was cut short reports why ────────────────────────
const source = () => new Readable({ objectMode: true, read() {} });
function track(overrides = {}) {
  return openTrack({ opusStream: source(), decoder: new PassThrough(), filler: new PassThrough(), out: new PassThrough().resume(), label: 't', log: quietLog, ...overrides });
}

test('a turn that ends with an error carries the first reason, a clean one none', async () => {
  const clean = track();
  assert.equal((await clean.stop()).error, null);
  for (const part of ['opusStream', 'decoder', 'filler', 'out']) {
    const stream = part === 'opusStream' ? source() : new PassThrough();
    const broken = track({ [part]: stream });
    stream.destroy(new Error(`${part} broke`));
    assert.match((await broken.stop()).error.message, new RegExp(`${part} broke`), part);
  }
});

test('a flush that has to be cut off counts as an error', async () => {
  const decoder = new PassThrough();
  decoder.end = () => decoder;
  const stuck = track({ decoder, flushTimeoutMs: 5 });
  assert.match((await stuck.stop()).error.message, /timed out/);
});

test('a turn of undecodable audio is lost, a few bad packets are not', async () => {
  const run = async (badPackets) => {
    const dir = mkdtempSync(join(tmpdir(), 'parley-lost-'));
    try {
      const speaking = new EventEmitter();
      const registry = new TrackRegistry();
      let onCorrupt;
      const { stopAll } = attachCapture({
        connection: { receiver: { speaking, subscribe: source } },
        guild: { members: { cache: { get: () => ({ displayName: 'Alice', user: { bot: false } }) } } },
        audioDir: dir, registry, log: quietLog,
        createDecoder: ({ onCorruptPacket }) => { onCorrupt = onCorruptPacket; return new PassThrough(); },
      });
      speaking.emit('start', 'u1');
      for (let i = 0; i < badPackets; i++) onCorrupt(new Error('corrupted'));
      await stopAll();
      return registry.failures().length;
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  assert.equal(await run(10), 0, '200 ms while the encryption is set up');
  assert.equal(await run(50), 1, 'a full second');
});
