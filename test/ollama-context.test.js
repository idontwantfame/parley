// Ollama's context window is small, and it drops what does not fit without
// saying so: a request must never be larger than the window it asks for.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OllamaSummarizer } from '../src/adapters/summarizer/ollama.js';
import { SUMMARY_PROMPT } from '../src/adapters/summarizer/notes.js';
import { validateSetup } from '../src/commands/setup-logic.js';
import { ollamaReply } from './helpers/ollama-stream.js';

const NOTES = { title: '', tldr: '要約。', topics: [], decisions: [], openQuestions: [], actionItems: [] };

function recorder(reply = {}) {
  const requests = [];
  const summarizer = new OllamaSummarizer('qwen', 'http://x', async (_url, request) => {
    requests.push(JSON.parse(request.body));
    return ollamaReply({ done_reason: 'stop', message: { content: JSON.stringify(NOTES) }, ...reply })();
  });
  return { requests, summarizer };
}

// One token per Japanese character is about what common tokenizers need.
const japaneseTokens = (text) => [...text].reduce((n, char) => n + (char.codePointAt(0) > 0x2e80 ? 1 : 0.25), 0);

test('a Japanese transcript is cut into parts that fit together with instructions and answer', async () => {
  const { requests, summarizer } = recorder();
  const line = `[00:01] 田中: ${'今日の会議では新しい計画について話しました。'.repeat(4)}\n`;
  const transcript = line.repeat(250);
  await summarizer.summarize(transcript, { attendees: ['田中'] });
  const parts = requests.filter((r) => r.format).map((r) => r.messages[0].content);
  assert.ok(parts.length > 4, `${parts.length} parts`);
  for (const { messages, options } of requests) {
    const total = japaneseTokens(messages[0].content) + options.num_predict;
    assert.ok(total <= options.num_ctx, `${Math.round(total)} tokens in a window of ${options.num_ctx}`);
  }
  const sent = parts.map((part) => part.slice(part.indexOf(':\n', part.indexOf('Transcript part')) + 2)).join('');
  assert.equal(sent, transcript, 'nothing is left out or sent twice');
});

test('an English transcript is cut as before', async () => {
  const { requests, summarizer } = recorder();
  await summarizer.summarize('a'.repeat(6500), { attendees: [] });
  assert.equal(requests.length, 1);
  await summarizer.summarize('a'.repeat(13_000), { attendees: [] });
  assert.equal(requests.filter((r) => r.format).length, 3);
});

test('a summary prompt that leaves no room for the transcript is an error with the reason', async () => {
  const { requests, summarizer } = recorder();
  await assert.rejects(summarizer.summarize('hello', { summaryPrompt: 'x'.repeat(20_000) }),
    /summary prompt is too long/i);
  assert.equal(requests.length, 0);
});

test('campaign background is left out before a meeting fails because of it', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const { requests, summarizer } = recorder();
  await summarizer.summarize('hello', { summaryPrompt: 'x'.repeat(11_000), campaignContext: '## Party\n- Thorin '.repeat(180) });
  assert.equal(requests.length, 1);
  assert.doesNotMatch(requests[0].messages[0].content, /Thorin/);
  assert.match(warn.mock.calls[0].arguments[0], /campaign journal/);
});

test('a reply whose prompt filled the window is reported in the log', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  await recorder({ prompt_eval_count: 1200 }).summarizer.ask('short');
  assert.equal(warn.mock.callCount(), 0);
  await recorder({ prompt_eval_count: 7900 }).summarizer.ask('long');
  assert.match(warn.mock.calls[0].arguments[0], /context window/);
});

test('settings refuse a summary prompt that cannot work with Ollama, but not with other providers', () => {
  const env = { ollama: { url: 'http://x' }, gemini: { apiKey: 'k' } };
  const summaryPrompt = 'x'.repeat(19_000);
  assert.match(validateSetup({ summaryPrompt }, env, { summarizerProvider: 'ollama' }).error, /too long for Ollama/);
  assert.match(validateSetup({ provider: 'ollama' }, env, { summarizerProvider: 'gemini', summaryPrompt }).error, /too long for Ollama/);
  assert.equal(validateSetup({ summaryPrompt }, env, { summarizerProvider: 'gemini' }).ok, true);
  assert.equal(validateSetup({ summaryPrompt: SUMMARY_PROMPT }, env, { summarizerProvider: 'ollama' }).ok, true);
  assert.equal(validateSetup({ use_thread: true }, env, { summarizerProvider: 'ollama', summaryPrompt }).ok, true, 'other settings can still be changed');
});

test('a long journal gets the room its answer needs, in a larger window if necessary', async () => {
  const { requests, summarizer } = recorder({ message: { content: 'ok' } });
  await summarizer.ask('Kto otworzył drzwi?');
  await summarizer.ask('ż'.repeat(3000), { answerChars: 8500 });
  await summarizer.ask('ż'.repeat(9000), { answerChars: 8500 });
  const [question, short, long] = requests.map((r) => r.options);
  assert.deepEqual([question.num_ctx, question.num_predict], [8192, 1800], 'questions stay as they were');
  assert.ok(short.num_predict >= 8500 * 0.36, 'Polish needs about 0.36 tokens per character');
  assert.equal(short.num_ctx, 8192, 'the usual window is kept when everything fits');
  assert.ok(long.num_ctx >= 9000 * 0.6 + long.num_predict, `window of ${long.num_ctx}`);
});
