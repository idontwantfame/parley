#!/usr/bin/env node
// Import a generated recording with the real programs: espeak-ng speaks it,
// ffmpeg converts it, and the sidecar at STT_URL transcribes it with the `tiny`
// model. The tests replace all of these, so a package update that breaks
// transcription, or that turns sentences into half-minute blocks, shows only here.
//
//   node scripts/check-real-transcription.mjs
//
// Works in a temporary folder and ignores .env. Used by
// .github/workflows/real-transcription.yml.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SENTENCES = [
  'Good morning everyone, and welcome to the weekly planning meeting.',
  'The new kitchen will be finished before the end of March.',
  'We still need a second offer for the windows on the ground floor.',
  'The painter can start on Monday if the walls are dry.',
  'Please send the updated budget to the whole team today.',
  'The garden has to wait until the weather is warmer.',
  'Two neighbours asked how long the noise will continue.',
  'We told them that the loud work ends on Friday afternoon.',
  'The next meeting is on Thursday at ten in the morning.',
  'Thank you all for your time, and have a good day.',
];
// Lines should be about one sentence each. A block of 30 seconds, which is what
// Whisper's own window gives, holds six of them.
const LINES = { min: SENTENCES.length - 3, max: SENTENCES.length * 2, seconds: 12, characters: 160 };
// The generated voice is hard to understand for the smallest model, so only
// most of the words have to be right.
const MIN_WORD_SHARE = 0.6;

const wordsOf = (text) => text.toLowerCase().match(/[a-z]+/g) ?? [];

/** What is wrong with the transcript lines ({ startMs, endMs, text }), as sentences. */
function problemsWith(lines) {
  const heard = new Set(wordsOf(lines.map((line) => line.text).join(' ')));
  const spoken = [...new Set(wordsOf(SENTENCES.join(' ')))];
  const share = spoken.filter((word) => heard.has(word)).length / spoken.length;
  const tooLong = lines.filter((line) => line.endMs - line.startMs > LINES.seconds * 1000 || line.text.length > LINES.characters);
  return [
    lines.length < LINES.min || lines.length > LINES.max
      ? `${lines.length} lines for ${SENTENCES.length} sentences (expected ${LINES.min} to ${LINES.max}).` : null,
    ...tooLong.map((line) => `A line of ${Math.round((line.endMs - line.startMs) / 1000)} s and ${line.text.length} characters: "${line.text.slice(0, 60)}…"`),
    share < MIN_WORD_SHARE ? `Only ${Math.round(share * 100)}% of the spoken words were recognized.` : null,
  ].filter(Boolean);
}

async function importGeneratedSpeech(dir) {
  // Before the app is loaded: no .env, and all data in the temporary folder.
  Object.assign(process.env, { PARLEY_ISOLATED: '1', DATA_DIR: dir, PARLEY_ENV_FILE: join(dir, '.env'), AUTO_EXPORT: '0' });
  const { openDb } = await import('../src/store/db.js');
  const { setGuildConfig } = await import('../src/store/config.js');
  const { FakeSummarizer } = await import('../src/adapters/summarizer/fake.js');
  const { runImport } = await import('../src/pipeline/import.js');

  const uploadPath = join(dir, 'upload.wav');
  execFileSync('espeak-ng', ['-v', 'en-us', '-s', '150', '-w', uploadPath, SENTENCES.join('\n\n')]);

  const db = openDb(join(dir, 'meetings.db'));
  try {
    setGuildConfig(db, 'check', { whisperModel: 'tiny', language: 'en' });
    const id = db.createImportedMeeting({ guildId: 'check', title: 'Generated speech', startedAt: new Date().toISOString() });
    await runImport(db, id, { uploadPath }, { summarizer: new FakeSummarizer() });
    if (statSync(join(dir, 'audio', String(id), 'mixed.mp3')).size === 0) throw new Error('ffmpeg wrote an empty recording.');
    return db.sql.prepare('SELECT start_ms AS startMs, end_ms AS endMs, text FROM utterances WHERE meeting_id = ? ORDER BY start_ms').all(id);
  } finally {
    db.sql.close();
  }
}

const dir = mkdtempSync(join(tmpdir(), 'parley-real-transcription-'));
try {
  const lines = await importGeneratedSpeech(dir);
  for (const { startMs, endMs, text } of lines) console.log(`${((endMs - startMs) / 1000).toFixed(1).padStart(5)} s  ${text}`);
  const problems = problemsWith(lines);
  for (const problem of problems) console.error(`Problem: ${problem}`);
  process.exitCode = problems.length ? 1 : 0;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
