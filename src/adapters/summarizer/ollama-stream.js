// Ollama /api/chat with a streamed reply: NDJSON, one line per generated token,
// the last line ("done": true) carrying done_reason and the timing counters.
//
// Unstreamed, Ollama sends nothing until the whole reply is written, so one
// deadline had to cover queueing, loading the model, reading the prompt AND
// writing every token: a slow but healthy machine was cut off mid-reply
// ("Ollama did not answer within 900s"). Streamed, the first line arrives with
// the first token, so two clocks replace that deadline: `firstTokenMs` for
// everything before the first token, then `idleMs` between lines. A reply that
// keeps producing tokens never times out; a stalled one still does.
import { httpError } from './errors.js';

export const FIRST_TOKEN_TIMEOUT_MS = 900_000;
export const IDLE_TIMEOUT_MS = 180_000;

const duration = (ms) => (ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)}s`);

function timeoutError(message) {
  const err = new Error(message);
  err.name = 'OllamaTimeoutError';
  return err;
}

/** One NDJSON line → its object (null when blank). An error line throws. */
function parseLine(text) {
  if (!text.trim()) return null;
  const line = JSON.parse(text);
  // A runner crash mid-reply: Ollama answers 500 for it unstreamed, so it
  // stays a retryable server error.
  if (line.error) throw httpError('Ollama', 500, line.error);
  return line;
}

// Read the stream to its final line, calling onActivity for every chunk.
async function readReply(stream, onActivity) {
  const decoder = new TextDecoder();
  let pending = '';
  let content = '';
  let final = null;
  const take = (text) => {
    const line = parseLine(text);
    if (!line || final) return;
    content += line.message?.content ?? '';
    if (line.done) final = line;
  };
  for await (const bytes of stream) {
    onActivity();
    const lines = (pending + decoder.decode(bytes, { stream: true })).split('\n');
    pending = lines.pop();
    lines.forEach(take);
  }
  take(pending + decoder.decode());
  if (!final) throw new Error('Ollama closed the connection before finishing its reply.');
  return { ...final, message: { ...final.message, role: 'assistant', content } };
}

/**
 * POST `body` to Ollama's chat endpoint `url` with streaming on and resolve the
 * reply in the unstreamed shape ({ message: { content }, done_reason, ... }).
 * `fetchImpl`'s own header/body timeouts must be longer than both clocks.
 */
export async function streamOllamaChat({
  fetchImpl, url, body, firstTokenMs = FIRST_TOKEN_TIMEOUT_MS, idleMs = IDLE_TIMEOUT_MS,
}) {
  const controller = new AbortController();
  let timer;
  const expireIn = (ms, message) => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(timeoutError(message)), ms);
  };
  expireIn(firstTokenMs, `Ollama did not start answering within ${duration(firstTokenMs)} ` +
    '(it was loading the model, reading the transcript, or busy with other requests).');
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, stream: true }),
      signal: controller.signal,
    });
    if (!res.ok) throw httpError('Ollama', res.status, await res.text().catch(() => ''));
    return await readReply(res.body, () => expireIn(idleMs,
      `Ollama stopped answering: no output for ${duration(idleMs)} in the middle of its reply.`));
  } catch (err) {
    throw controller.signal.aborted ? controller.signal.reason : err;
  } finally {
    clearTimeout(timer);
  }
}
