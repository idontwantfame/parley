import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOpenAICompatibleSTT, normalize } from '../src/adapters/stt/openai-compatible.js';
import { wavHeader } from '../src/voice/audio.js';
import {
  getSTT, resolveSttModel, sttProviderReady, availableSttProviders,
  STT_PROVIDERS, STT_MODELS,
} from '../src/adapters/stt/index.js';

const fakeRead = async () => Buffer.from('RIFFfake');

function captureFetch(responses) {
  const calls = [];
  let i = 0;
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const r = responses[i++];
    if (r instanceof Error) throw r;
    return {
      ok: r.ok, status: r.status,
      json: async () => r.body,
      text: async () => (typeof r.body === 'string' ? r.body : JSON.stringify(r.body)),
    };
  };
  return { fetchImpl, calls };
}

// ── normalize ──────────────────────────────────────────────────────────────

test('normalize keeps top-level words and trims text', () => {
  const out = normalize({ text: '  hi there ', words: [{ word: 'hi', start: 0, end: 0.5 }], language: 'en' });
  assert.equal(out.text, 'hi there');
  assert.equal(out.words.length, 1);
  assert.equal(out.words[0].end, 0.5);
  assert.equal(out.language, 'en');
});

test('normalize derives words from segments when words missing', () => {
  const out = normalize({ text: 'a b', segments: [{ text: 'a', start: 0, end: 1 }, { text: 'b', start: 1, end: 2 }] });
  assert.equal(out.words.length, 2);
  assert.equal(out.words[1].end, 2);
});

test('normalize tolerates an empty/garbage body', () => {
  assert.deepEqual(normalize(null), { text: '', words: [], language: undefined });
  assert.deepEqual(normalize({}), { text: '', words: [], language: undefined });
});

// ── createOpenAICompatibleSTT ────────────────────────────────────────────────

test('openai-compatible posts to /audio/transcriptions with bearer + verbose_json', async () => {
  const { fetchImpl, calls } = captureFetch([{ ok: true, status: 200, body: { text: 'hello', words: [{ word: 'hello', start: 0, end: 1 }] } }]);
  const stt = createOpenAICompatibleSTT(
    { baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', label: 'OpenAI STT' },
    { fetchImpl, readFile: fakeRead },
  );
  const out = await stt('/tmp/a.wav', { model: 'whisper-1', language: 'en' });
  assert.equal(out.text, 'hello');
  assert.equal(out.words[0].end, 1);
  assert.equal(calls[0].url, 'https://api.openai.com/v1/audio/transcriptions');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer sk-test');
  const form = calls[0].init.body;
  assert.equal(form.get('model'), 'whisper-1');
  assert.equal(form.get('response_format'), 'verbose_json');
  assert.equal(form.get('language'), 'en');
});

test('openai-compatible omits language when auto', async () => {
  const { fetchImpl, calls } = captureFetch([{ ok: true, status: 200, body: { text: 'x', words: [] } }]);
  const stt = createOpenAICompatibleSTT({ baseUrl: 'http://x/v1', apiKey: 'k' }, { fetchImpl, readFile: fakeRead });
  await stt('/tmp/a.wav', { model: 'whisper-1', language: 'auto' });
  assert.equal(calls[0].init.body.get('language'), null);
});

test('openai-compatible strips trailing slash from baseUrl', async () => {
  const { fetchImpl, calls } = captureFetch([{ ok: true, status: 200, body: { text: 'x', words: [] } }]);
  const stt = createOpenAICompatibleSTT({ baseUrl: 'http://x/v1/', apiKey: 'k' }, { fetchImpl, readFile: fakeRead });
  await stt('/tmp/a.wav', {});
  assert.equal(calls[0].url, 'http://x/v1/audio/transcriptions');
});

test('openai-compatible throws a clear error without an API key', async () => {
  const stt = createOpenAICompatibleSTT({ baseUrl: 'http://x/v1', apiKey: '' }, { fetchImpl: async () => { throw new Error('should not fetch'); }, readFile: fakeRead });
  await assert.rejects(stt('/tmp/a.wav', {}), /API key is not set/);
});

test('openai-compatible surfaces HTTP error body after retries', async () => {
  const { fetchImpl } = captureFetch([
    { ok: false, status: 401, body: 'bad key' },
    { ok: false, status: 401, body: 'bad key' },
  ]);
  await assert.rejects(
    createOpenAICompatibleSTT({ baseUrl: 'http://x/v1', apiKey: 'k' }, { fetchImpl, readFile: fakeRead, retries: 1 })('/tmp/a.wav', {}),
    /HTTP 401: bad key/,
  );
});

test('openai-compatible retries once then succeeds', async () => {
  const { fetchImpl } = captureFetch([new Error('net'), { ok: true, status: 200, body: { text: 'ok', words: [] } }]);
  const out = await createOpenAICompatibleSTT({ baseUrl: 'http://x/v1', apiKey: 'k' }, { fetchImpl, readFile: fakeRead, retries: 1 })('/tmp/a.wav', {});
  assert.equal(out.text, 'ok');
});

test('gpt-4o transcribe models get plain json and one segment spanning the track', async () => {
  // These models reject verbose_json / word timestamps (HTTP 400 on every track).
  const wav = Buffer.concat([wavHeader(64_000), Buffer.alloc(64_000)]); // 2s of 16kHz mono s16le
  for (const model of ['gpt-4o-transcribe', 'gpt-4o-mini-transcribe']) {
    const { fetchImpl, calls } = captureFetch([{ ok: true, status: 200, body: { text: ' hello there ' } }]);
    const stt = createOpenAICompatibleSTT({ baseUrl: 'http://x/v1', apiKey: 'k' }, { fetchImpl, readFile: async () => wav });
    const out = await stt('/tmp/a.wav', { model });
    const form = calls[0].init.body;
    assert.equal(form.get('response_format'), 'json');
    assert.equal(form.get('timestamp_granularities[]'), null);
    assert.equal(out.text, 'hello there');
    assert.deepEqual(out.words, [{ word: 'hello there', start: 0, end: 2 }]);
  }
});

test('whisper models keep verbose_json with word timestamps', async () => {
  const { fetchImpl, calls } = captureFetch([{ ok: true, status: 200, body: { text: 'x', words: [] } }]);
  await createOpenAICompatibleSTT({ baseUrl: 'http://x/v1', apiKey: 'k' }, { fetchImpl, readFile: fakeRead })('/tmp/a.wav', { model: 'whisper-1' });
  assert.equal(calls[0].init.body.get('response_format'), 'verbose_json');
  assert.equal(calls[0].init.body.get('timestamp_granularities[]'), 'word');
});

test('openai-compatible does not retry a 4xx or a timeout', async () => {
  const bad = captureFetch([{ ok: false, status: 400, body: 'unsupported response_format' }, { ok: true, status: 200, body: { text: 'x' } }]);
  await assert.rejects(
    createOpenAICompatibleSTT({ baseUrl: 'http://x/v1', apiKey: 'k' }, { fetchImpl: bad.fetchImpl, readFile: fakeRead, retries: 2 })('/tmp/a.wav', { model: 'whisper-1' }),
    /HTTP 400: unsupported response_format/,
  );
  assert.equal(bad.calls.length, 1);
  const slow = captureFetch([new DOMException('timeout', 'TimeoutError'), { ok: true, status: 200, body: { text: 'x' } }]);
  await assert.rejects(
    createOpenAICompatibleSTT({ baseUrl: 'http://x/v1', apiKey: 'k' }, { fetchImpl: slow.fetchImpl, readFile: fakeRead, retries: 2 })('/tmp/a.wav', { model: 'whisper-1' }),
    /timed out/,
  );
  assert.equal(slow.calls.length, 1);
});

test('gpt-transcribe gets plain json and its language hint as languages[]', async () => {
  const wav = Buffer.concat([wavHeader(64_000), Buffer.alloc(64_000)]); // 2s of 16kHz mono s16le
  const { fetchImpl, calls } = captureFetch([{ ok: true, status: 200, body: { text: ' dzień dobry ', languages: [{ code: 'pl' }] } }]);
  const stt = createOpenAICompatibleSTT({ baseUrl: 'http://x/v1', apiKey: 'k' }, { fetchImpl, readFile: async () => wav });
  const out = await stt('/tmp/a.wav', { model: 'gpt-transcribe', language: 'pl' });
  const form = calls[0].init.body;
  assert.equal(form.get('response_format'), 'json');
  assert.equal(form.get('timestamp_granularities[]'), null);
  assert.deepEqual(form.getAll('languages[]'), ['pl']);
  assert.equal(form.get('language'), null); // gpt-transcribe rejects the singular field
  assert.equal(out.language, 'pl');
  assert.deepEqual(out.words, [{ word: 'dzień dobry', start: 0, end: 2 }]);
});

test('gpt-transcribe sends no language hint when the language is auto-detected', async () => {
  const { fetchImpl, calls } = captureFetch([{ ok: true, status: 200, body: { text: 'x', languages: [] } }]);
  const out = await createOpenAICompatibleSTT({ baseUrl: 'http://x/v1', apiKey: 'k' }, { fetchImpl, readFile: fakeRead })('/tmp/a.wav', { model: 'gpt-transcribe', language: 'auto' });
  assert.deepEqual(calls[0].init.body.getAll('languages[]'), []);
  assert.equal(out.language, undefined);
});

test('rate limits and request timeouts are retried, unlike other 4xx errors', async () => {
  for (const status of [408, 429]) {
    const { fetchImpl, calls } = captureFetch([{ ok: false, status, body: 'slow down' }, { ok: true, status: 200, body: { text: 'ok' } }]);
    const out = await createOpenAICompatibleSTT({ baseUrl: 'http://x/v1', apiKey: 'k' }, { fetchImpl, readFile: fakeRead, retries: 1 })('/tmp/a.wav', { model: 'whisper-1' });
    assert.equal(out.text, 'ok', `status ${status}`);
    assert.equal(calls.length, 2);
  }
});

test('the OpenAI model list offers gpt-transcribe', () => {
  assert.ok(STT_MODELS.openai.includes('gpt-transcribe'));
});

// ── resolver / model selection ───────────────────────────────────────────────

test('resolveSttModel uses whisperModel for sidecar', () => {
  assert.equal(resolveSttModel({ sttProvider: 'sidecar', whisperModel: 'medium' }), 'medium');
  assert.equal(resolveSttModel({ whisperModel: 'base' }), 'base'); // provider defaults to sidecar
});

test('resolveSttModel uses sttModel for cloud, falling back to default', () => {
  assert.equal(resolveSttModel({ sttProvider: 'openai', sttModel: 'gpt-4o-transcribe' }), 'gpt-4o-transcribe');
  assert.equal(resolveSttModel({ sttProvider: 'openai' }), 'whisper-1');
});

test('getSTT returns sidecar transcriber by default', async () => {
  const { fetchImpl, calls } = captureFetch([{ ok: true, status: 200, body: { text: 'sb', words: [] } }]);
  const stt = getSTT({ sttProvider: 'sidecar' }, { sttUrl: 'http://side:8000' }, { fetchImpl, readFile: fakeRead });
  const out = await stt('/tmp/a.wav', { model: 'small' });
  assert.equal(out.text, 'sb');
  assert.equal(calls[0].url, 'http://side:8000/transcribe');
});

test('getSTT builds an OpenAI transcriber hitting the openai base url', async () => {
  const { fetchImpl, calls } = captureFetch([{ ok: true, status: 200, body: { text: 'g', words: [] } }]);
  const stt = getSTT({ sttProvider: 'openai' }, { openai: { apiKey: 'ok', baseUrl: 'https://api.openai.com/v1' } }, { fetchImpl, readFile: fakeRead });
  await stt('/tmp/a.wav', { model: 'whisper-1' });
  assert.match(calls[0].url, /api\.openai\.com\/v1\/audio\/transcriptions$/);
  assert.equal(calls[0].init.headers.Authorization, 'Bearer ok');
});

test('getSTT throws on an unknown provider', () => {
  assert.throws(() => getSTT({ sttProvider: 'nope' }, {}), /Unknown STT provider/);
});

// ── readiness / availability ─────────────────────────────────────────────────

test('sttProviderReady reflects key/url presence', () => {
  assert.equal(sttProviderReady('sidecar', { sttUrl: 'http://x' }).ok, true);
  assert.equal(sttProviderReady('openai', { openai: { apiKey: 'k' } }).ok, true);
  assert.equal(sttProviderReady('openai', { openai: { apiKey: '' } }).ok, false);
  assert.equal(sttProviderReady('openai', {}).missing, 'OPENAI_API_KEY');
});

test('availableSttProviders lists every provider with models + readiness', () => {
  const list = availableSttProviders({ sttUrl: 'http://x', openai: { apiKey: 'k' } });
  assert.deepEqual(list.map((p) => p.provider), STT_PROVIDERS);
  const openai = list.find((p) => p.provider === 'openai');
  assert.equal(openai.ok, true);
  assert.deepEqual(openai.models, STT_MODELS.openai);
  assert.equal(list.find((p) => p.provider === 'sidecar').ok, true);
});

test('whisper models also request segment timestamps for sentence-level lines', async () => {
  const { fetchImpl, calls } = captureFetch([{ ok: true, status: 200, body: { text: 'x', words: [] } }]);
  await createOpenAICompatibleSTT({ baseUrl: 'http://x/v1', apiKey: 'k' }, { fetchImpl, readFile: fakeRead })('/tmp/a.wav', { model: 'whisper-1' });
  assert.deepEqual(calls[0].init.body.getAll('timestamp_granularities[]'), ['word', 'segment']);
});

test('normalize passes segments through, trimmed', () => {
  const out = normalize({ text: 'a. b.', words: [{ word: 'a', start: 0, end: 1 }],
    segments: [{ text: ' a.', start: 0, end: 1 }, { text: ' b.', start: 1, end: 2 }] });
  assert.deepEqual(out.segments, [{ start: 0, end: 1, text: 'a.' }, { start: 1, end: 2, text: 'b.' }]);
});
