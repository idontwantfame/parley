import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OllamaSummarizer } from '../src/adapters/summarizer/ollama.js';
import { OpenAISummarizer } from '../src/adapters/summarizer/openai.js';
import { OpenCodeSummarizer } from '../src/adapters/summarizer/opencode.js';
import { OpenRouterSummarizer } from '../src/adapters/summarizer/openrouter.js';
import { getSummarizer } from '../src/adapters/summarizer/index.js';
import { DEFAULT_MODELS } from '../src/adapters/summarizer/models.js';
import { ollamaReply } from './helpers/ollama-stream.js';

const okJson = (body) => async () => ({ ok: true, status: 200, json: async () => body });

test('OllamaSummarizer parses message content JSON', async () => {
  const fetchImpl = ollamaReply({ message: { content: '{"tldr":"o","topics":[],"decisions":[],"openQuestions":[],"actionItems":[]}' } });
  const s = new OllamaSummarizer('qwen', 'http://x', fetchImpl);
  const out = await s.summarize('t', { attendees: [] });
  assert.equal(out.tldr, 'o');
});

test('OllamaSummarizer retries output-length failures with a compact prompt', async () => {
  const requests = [];
  const notes = { title: '', tldr: 'Summary', topics: [], decisions: [], openQuestions: [], actionItems: [] };
  const s = new OllamaSummarizer('qwen', 'http://x', async (_url, request) => {
    requests.push(JSON.parse(request.body));
    return requests.length === 1
      ? ollamaReply({ done_reason: 'length', message: { content: '{"tldr":' } })()
      : ollamaReply({ done_reason: 'stop', message: { content: JSON.stringify(notes) } })();
  });
  assert.deepEqual(await s.summarize('Transcript', {}), notes);
  assert.ok(requests[1].options.num_predict > requests[0].options.num_predict);
  assert.match(requests[1].messages[0].content, /return a complete JSON object/i);
});

test('OllamaSummarizer sends every transcript chunk and merges structured notes in the chosen language', async () => {
  const requests = [];
  const progress = [];
  const sentences = [
    'Die Gruppe begann im Dorf.', 'Sie erreichte den Tempel.', 'Der Eingang war verriegelt.',
    'Alex fand einen Schlüssel.', 'Die Tür öffnete sich.', 'Ein Wächter erschien.',
    'Die Gruppe verhandelte.', 'Der Wächter brach auf.', 'Die Gruppe blieb im Tempel.',
  ];
  const s = getSummarizer({
    summarizerProvider: 'ollama', summarizerModel: 'qwen',
    overviewPrompt: 'Explain where the group left off.',
  }, { ollama: { url: 'http://x' } });
  s.fetchImpl = async (_url, request) => {
    const body = JSON.parse(request.body);
    requests.push(body);
    if (body.messages[0].content.includes('Write a title')) return ollamaReply({ message: { content: 'Verhandlung im Tempel' } })();
    if (!body.format) {
      return ollamaReply({
        done_reason: 'length',
        message: { content: sentences.join(' ') + ' Ein abgeschnittener' },
      })();
    }
    const finalChunk = body.messages[0].content.includes('LAST');
    const notes = {
      title: finalChunk ? 'Abschluss' : 'Planungsrunde',
      tldr: 'Teilergebnis',
      topics: [{ title: finalChunk ? ' PLANUNG ' : 'Planung', points: [finalChunk ? 'Abschluss' : 'Auftakt'] }],
      decisions: ['Termin bestätigt'], openQuestions: [],
      actionItems: [{ assignee: 'Alex', task: 'Termin mitteilen' }],
    };
    return ollamaReply({ message: { content: JSON.stringify(notes) } })();
  };
  const input = 'FIRST' + 'a'.repeat(26000) + 'LAST';
  assert.deepEqual(await s.summarize(input, {
    summaryLanguage: 'de', summaryPrompt: 'Extract the important facts.',
  }, { onProgress: (event) => progress.push(event) }), {
    title: 'Verhandlung im Tempel', // a long meeting is named after its overview, not its first part
    tldr: [...sentences.slice(0, 7), sentences.at(-1)].join(' '),
    topics: [{ title: 'Planung', points: ['Auftakt', 'Abschluss'] }],
    decisions: ['Termin bestätigt'], openQuestions: [],
    actionItems: [{ assignee: 'Alex', task: 'Termin mitteilen' }],
  });
  const chunks = requests.filter((request) => request.messages[0].content.includes('Transcript part '));
  assert.equal(chunks.length, 5);
  assert.ok(chunks[0].messages[0].content.includes('FIRST'));
  assert.ok(chunks[4].messages[0].content.includes('LAST'));
  assert.ok(chunks.every((request) => request.messages[0].content.includes('Extract the important facts.')));
  assert.ok(chunks.every((request) => !request.messages[0].content.includes('Explain where the group left off.')));
  assert.equal(requests.length, 7);
  const overview = requests.at(-2);
  assert.deepEqual(progress[0], { stage: 'chunks', total: 5, overviewTotal: 1 });
  assert.deepEqual(progress[6], { stage: 'overview', total: 1 });
  assert.equal(progress.length, 8);
  assert.ok([...progress.slice(1, 6), progress[7]].every(({ durationMs }) => Number.isInteger(durationMs) && durationMs >= 0));
  assert.equal(overview.format, undefined);
  assert.match(overview.messages[0].content, /^Explain where the group left off\./);
  assert.match(overview.messages[0].content, /final overview.+at most 8 sentences/);
  assert.ok(overview.options.num_predict > 360);
  for (const request of requests) {
    assert.ok(request.messages[0].content.includes('Write the entire summary in German.'));
    assert.equal(request.options.num_ctx, 8192);
  }
  assert.ok(chunks.every((request) => request.format.type === 'object'));
});

test('Ollama keeps intermediate overviews short when the final overview is customized', async () => {
  const requests = [];
  const reply = 'They arrived. The gate was open. They followed the path. They met a guide. They camped.';
  const s = new OllamaSummarizer('qwen', 'http://x', async (_url, request) => {
    requests.push(JSON.parse(request.body));
    return ollamaReply({ done_reason: 'stop', message: { content: reply } })();
  }, { overviewPrompt: 'Describe how the session ended.' });
  const parts = Array.from({ length: 9 }, (_, index) => ({ tldr: `Event ${index} happened.` }));
  assert.equal(await s.combineOverviews(parts, {}), reply);
  assert.match(requests[0].messages[0].content, /intermediate overview.+at most 4 sentences/);
  assert.match(requests[1].messages[0].content, /final overview.+at most 8 sentences/);
  assert.doesNotMatch(requests[1].messages[0].content, /met a guide/);
});

test('OpenAISummarizer parses choices[0].message.content JSON', async () => {
  const fetchImpl = okJson({ choices: [{ message: { content: '{"tldr":"oa","actionItems":[]}' } }] });
  const s = new OpenAISummarizer('gpt-x', 'http://x', 'key', fetchImpl);
  const out = await s.summarize('t', { attendees: [] });
  assert.equal(out.tldr, 'oa');
});

test('OpenCodeSummarizer hits zen chat/completions and parses content JSON', async () => {
  let calledUrl;
  const fetchImpl = async (url) => {
    calledUrl = url;
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"tldr":"oc","actionItems":[]}' } }] }) };
  };
  const s = new OpenCodeSummarizer('minimax-m3', 'https://opencode.ai/zen/go/v1', 'key', fetchImpl);
  const out = await s.summarize('t', { attendees: [] });
  assert.equal(out.tldr, 'oc');
  assert.equal(calledUrl, 'https://opencode.ai/zen/go/v1/chat/completions');
});

test('OpenCodeSummarizer throws clear missing-key error', () => {
  assert.throws(() => new OpenCodeSummarizer('gpt-5.5', 'http://x', ''), /OPENCODE_API_KEY/);
});

test('OpenRouterSummarizer hits openrouter chat/completions and parses content JSON', async () => {
  let calledUrl;
  let calledHeaders;
  const fetchImpl = async (url, opts) => {
    calledUrl = url;
    calledHeaders = opts.headers;
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"tldr":"or","actionItems":[]}' } }] }) };
  };
  const s = new OpenRouterSummarizer('openai/gpt-4o-mini', 'https://openrouter.ai/api/v1', 'key', fetchImpl);
  const out = await s.summarize('t', { attendees: [] });
  assert.equal(out.tldr, 'or');
  assert.equal(calledUrl, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(calledHeaders.authorization, 'Bearer key');
  assert.equal(calledHeaders['HTTP-Referer'], 'https://github.com/SakethKanchi/parley');
  assert.equal(calledHeaders['X-Title'], 'Parley');
});

test('OpenRouterSummarizer throws clear missing-key error', () => {
  assert.throws(() => new OpenRouterSummarizer('openai/gpt-4o-mini', 'http://x', ''), /OPENROUTER_API_KEY/);
});

test('getSummarizer builds ollama + openai + opencode + openrouter providers', () => {
  assert.equal(getSummarizer({ summarizerProvider: 'ollama', summarizerModel: 'qwen' }).constructor.name, 'OllamaSummarizer');
  assert.equal(
    getSummarizer({ summarizerProvider: 'openai', summarizerModel: 'gpt-x' }, { openai: { apiKey: 'k', baseUrl: 'http://x' } }).constructor.name,
    'OpenAISummarizer'
  );
  assert.equal(
    getSummarizer({ summarizerProvider: 'opencode', summarizerModel: 'minimax-m3' }, { opencode: { apiKey: 'k', baseUrl: 'http://x' } }).constructor.name,
    'OpenCodeSummarizer'
  );
  assert.equal(
    getSummarizer({ summarizerProvider: 'openrouter', summarizerModel: 'anthropic/claude-sonnet-4' }, { openrouter: { apiKey: 'k', baseUrl: 'http://x' } }).constructor.name,
    'OpenRouterSummarizer'
  );
});

test('gateway providers fall back to DEFAULT_MODELS when no model is set', () => {
  const opencode = getSummarizer({ summarizerProvider: 'opencode' }, { opencode: { apiKey: 'k', baseUrl: 'http://x' } });
  assert.equal(opencode.model, DEFAULT_MODELS.opencode);
  const openrouter = getSummarizer({ summarizerProvider: 'openrouter' }, { openrouter: { apiKey: 'k', baseUrl: 'http://x' } });
  assert.equal(openrouter.model, DEFAULT_MODELS.openrouter);
});

test('summarizer prompt includes the summary-language instruction', async () => {
  let sentBody;
  const fetchImpl = async (_url, opts) => {
    sentBody = JSON.parse(opts.body);
    return { ok: true, json: async () => ({ choices: [{ message: { content: '{"tldr":"x"}' } }] }) };
  };
  const s = new OpenAISummarizer('m', 'http://x', 'k', fetchImpl);
  await s.summarize('hello transcript', { attendees: ['Sam'], summaryLanguage: 'de' });
  const prompt = sentBody.messages[0].content;
  assert.match(prompt, /Write the entire summary in German\./);
});

test('summarizer uses a configured prompt with the language and transcript', async () => {
  let sentBody;
  const fetchImpl = async (_url, opts) => {
    sentBody = JSON.parse(opts.body);
    return { ok: true, json: async () => ({ choices: [{ message: { content: '{"tldr":"x"}' } }] }) };
  };
  const s = new OpenAISummarizer('m', 'http://x', 'k', fetchImpl);
  await s.summarize('hello transcript', { summaryPrompt: 'Use my custom format.', summaryLanguage: 'de' });
  const prompt = sentBody.messages[0].content;
  assert.match(prompt, /^Use my custom format\./);
  assert.match(prompt, /Write the entire summary in German\./);
  assert.match(prompt, /Transcript:\nhello transcript/);
});

test('OllamaSummarizer gives up when no first token arrives in time, without retrying', async () => {
  const { createServer } = await import('node:http');
  let requests = 0;
  const server = createServer((req) => { requests++; req.resume(); }); // never answers
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const s = new OllamaSummarizer('qwen', `http://127.0.0.1:${server.address().port}`, undefined, { firstTokenMs: 300 });
    const started = Date.now();
    await assert.rejects(s.ask('hi'), /Ollama did not start answering within/);
    assert.ok(Date.now() - started < 2400);
    assert.equal(requests, 1);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test('OllamaSummarizer turns thinking off unless asked, and gives a thinking model room to reason', async () => {
  const sent = [];
  const notes = { tldr: 'Summary', topics: [], decisions: [], openQuestions: [], actionItems: [] };
  const fetchImpl = async (_url, request) => {
    sent.push(JSON.parse(request.body));
    return ollamaReply({ message: { content: JSON.stringify(notes) } })();
  };
  await new OllamaSummarizer('qwen', 'http://x', fetchImpl).summarize('Transcript', {});
  await new OllamaSummarizer('qwen', 'http://x', fetchImpl).ask('Who?');
  const [plainNotes, plainAsk] = sent;
  assert.equal(plainNotes.think, false);
  assert.equal(plainAsk.think, false);
  assert.equal(plainNotes.options.num_ctx, 8192);

  await new OllamaSummarizer('qwen', 'http://x', fetchImpl, { think: true }).summarize('Transcript', {});
  const thinking = sent[2];
  // Left to the model's default: Ollama rejects think:true for a model that cannot think.
  assert.equal('think' in thinking, false);
  assert.ok(thinking.options.num_predict > plainNotes.options.num_predict);
  assert.ok(thinking.options.num_ctx > plainNotes.options.num_ctx);
});

test('getSummarizer passes the server\'s Ollama thinking setting to the adapter', () => {
  assert.equal(getSummarizer({ summarizerProvider: 'ollama', summarizerModel: 'qwen', ollamaThink: true }).think, true);
  assert.equal(getSummarizer({ summarizerProvider: 'ollama', summarizerModel: 'qwen', ollamaThink: false }).think, false);
});
