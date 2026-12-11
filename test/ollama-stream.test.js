import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { streamOllamaChat, IDLE_TIMEOUT_MS, FIRST_TOKEN_TIMEOUT_MS } from '../src/adapters/summarizer/ollama-stream.js';
import { fetchWithTimeouts } from '../src/adapters/http.js';
import { isRetryable } from '../src/adapters/summarizer/errors.js';

const line = (obj) => `${JSON.stringify(obj)}\n`;
const token = (content) => line({ message: { role: 'assistant', content }, done: false });
const DONE = line({ message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', eval_count: 3 });
const fast = { firstTokenMs: 300, idleMs: 200 };

// A local server whose handler writes the reply; returns its URL + a teardown.
async function ollamaServer(handler) {
  const requests = [];
  const timers = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      requests.push(JSON.parse(body));
      handler(res, (fn, ms) => timers.push(setTimeout(fn, ms)));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}/api/chat`,
    requests,
    async close() {
      timers.forEach(clearTimeout);
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}
const call = (url, options = fast) => streamOllamaChat({
  fetchImpl: fetchWithTimeouts(5_000), url, body: { model: 'qwen', messages: [] }, ...options,
});

test('the timeouts give a slow machine room: 15 min to the first token, 3 min between tokens', () => {
  assert.equal(FIRST_TOKEN_TIMEOUT_MS, 900_000);
  assert.equal(IDLE_TIMEOUT_MS, 180_000);
});

test('a streamed reply is assembled into one message with the final line\'s details', async (t) => {
  const srv = await ollamaServer((res) => res.end(token('Hel') + token('lo') + DONE));
  t.after(() => srv.close());
  const reply = await call(srv.url);
  assert.equal(reply.message.content, 'Hello');
  assert.equal(reply.done_reason, 'stop');
  assert.equal(reply.eval_count, 3);
  assert.equal(srv.requests[0].stream, true);
});

test('lines split across network chunks are still parsed', async (t) => {
  const text = token('Hel') + token('lo') + DONE;
  const srv = await ollamaServer((res, later) => {
    res.write(text.slice(0, 10));
    later(() => res.write(text.slice(10, 50)), 20);
    later(() => res.end(text.slice(50)), 40);
  });
  t.after(() => srv.close());
  assert.equal((await call(srv.url)).message.content, 'Hello');
});

test('a reply that keeps streaming for longer than both timeouts still succeeds', async (t) => {
  const srv = await ollamaServer((res, later) => {
    for (let i = 0; i < 8; i++) later(() => res.write(token(`${i}`)), 100 * (i + 1));
    later(() => res.end(DONE), 900);
  });
  t.after(() => srv.close());
  assert.equal((await call(srv.url)).message.content, '01234567');
});

test('no first token in time fails with a message naming the wait', async (t) => {
  const srv = await ollamaServer(() => {}); // queued or loading: sends nothing
  t.after(() => srv.close());
  const started = Date.now();
  await assert.rejects(call(srv.url), /Ollama did not start answering within/);
  assert.ok(Date.now() - started < 2_000);
});

test('a reply that stalls midway fails once nothing arrives for the idle timeout', async (t) => {
  const srv = await ollamaServer((res) => res.write(token('Hel'))); // then silence
  t.after(() => srv.close());
  await assert.rejects(call(srv.url, { firstTokenMs: 5_000, idleMs: 200 }), /Ollama stopped answering/);
});

test('an error line from Ollama fails the call as a retryable server error', async (t) => {
  const srv = await ollamaServer((res) => res.end(token('Hel') + line({ error: 'model runner has unexpectedly stopped' })));
  t.after(() => srv.close());
  const err = await call(srv.url).catch((e) => e);
  assert.match(err.message, /model runner has unexpectedly stopped/);
  assert.ok(isRetryable(err));
});

test('a reply cut off before its final line fails instead of returning a partial answer', async (t) => {
  const srv = await ollamaServer((res) => res.end(token('Hel')));
  t.after(() => srv.close());
  await assert.rejects(call(srv.url), /before finishing/);
});

test('an HTTP error status keeps its status', async (t) => {
  const srv = await ollamaServer((res) => { res.statusCode = 404; res.end('{"error":"model \\"qwen\\" not found"}'); });
  t.after(() => srv.close());
  const err = await call(srv.url).catch((e) => e);
  assert.equal(err.status, 404);
  assert.match(err.message, /not found/);
});
