// A turn that is too large for one cloud request is sent in parts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOpenAICompatibleSTT } from '../src/adapters/stt/openai-compatible.js';

const SECOND = 32_000; // bytes of 16 kHz, 16-bit, mono audio
const MIB = 1024 ** 2;

// Loud everywhere, except at the given seconds.
function pcm(seconds, quietAt = []) {
  const samples = new Int16Array(seconds * 16_000);
  for (let i = 0; i < samples.length; i++) samples[i] = i % 2 ? 8000 : -8000;
  for (const at of quietAt) samples.fill(0, at * 16_000, (at + 1) * 16_000);
  return Buffer.from(samples.buffer);
}

function cloud(reply) {
  const requests = [];
  const fetchImpl = async (_url, { body }) => {
    const file = body.get('file');
    const bytes = Buffer.from(await file.arrayBuffer());
    requests.push({ name: file.name, bytes, seconds: (bytes.length - 44) / SECOND });
    return { ok: true, json: async () => reply(requests.length, requests.at(-1)) };
  };
  return { requests, fetchImpl };
}

const transcriber = (audio, { fetchImpl, ...deps }) => createOpenAICompatibleSTT(
  { baseUrl: 'http://cloud', apiKey: 'k' }, { fetchImpl, readFile: async () => audio, sleep: async () => {}, ...deps });

test('16 minutes without a pause are sent in parts, and the times still fit the whole turn', async () => {
  const audio = pcm(960, [640, 700]);
  const { requests, fetchImpl } = cloud((n) => ({
    text: `part ${n}`, language: 'en', words: [{ word: `word${n}`, start: 1, end: 2 }], segments: [{ start: 1, end: 2, text: `part ${n}` }] }));
  const result = await transcriber(audio, { fetchImpl })('/a/alice_1000.pcm', { model: 'whisper-1' });
  assert.equal(requests.length, 2);
  assert.ok(requests.every(({ bytes }) => bytes.length <= 20 * MIB));
  assert.ok(Math.abs(requests[0].seconds - 640.5) < 0.6, `cut at ${requests[0].seconds} s, in the pause`);
  assert.deepEqual(Buffer.concat(requests.map(({ bytes }) => bytes.subarray(44))), audio, 'every sample is sent once');
  for (const { bytes, name } of requests) {
    assert.equal(name, 'alice_1000.wav');
    assert.equal(bytes.readUInt32LE(40), bytes.length - 44, 'a valid WAV of its own');
    assert.equal(bytes.readUInt32LE(4), bytes.length - 8);
  }
  const shift = requests[0].seconds;
  assert.equal(result.text, 'part 1 part 2');
  assert.deepEqual(result.words.map((w) => [w.word, w.start]), [['word1', 1], ['word2', 1 + shift]]);
  assert.deepEqual(result.segments.map((s) => s.end), [2, 2 + shift]);
  assert.equal(result.language, 'en');
});

test('a text-only model gets one line per part', async () => {
  const { requests, fetchImpl } = cloud((n) => ({ text: `part ${n}` }));
  const { words } = await transcriber(pcm(700), { fetchImpl })('/a/alice_1000.pcm', { model: 'gpt-transcribe' });
  assert.deepEqual(words, [{ word: 'part 1', start: 0, end: requests[0].seconds }, { word: 'part 2', start: requests[0].seconds, end: 700 }]);
});

test('a normal turn is sent whole, and a failing part fails the turn', async () => {
  const whole = cloud(() => ({ text: 'hi' }));
  await transcriber(pcm(60), whole)('/a/alice_1000.pcm', { model: 'whisper-1' });
  assert.equal(whole.requests.length, 1);
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return calls === 1 ? { ok: true, json: async () => ({ text: 'x' }) } : { ok: false, status: 400, text: async () => 'bad' }; };
  await assert.rejects(transcriber(pcm(700), { fetchImpl })('/a/alice_1000.pcm', { model: 'whisper-1' }), /400/);
});
