// Notes in the language that is set: a small model that reads a long prompt can
// slip into another one, for some parts of a meeting only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isInOtherScript, languageReminder } from '../src/adapters/summarizer/languages.js';
import { OllamaSummarizer } from '../src/adapters/summarizer/ollama.js';
import { buildJournalUpdatePrompt, checkJournalUpdate } from '../src/campaign/journal.js';
import { ollamaReply } from './helpers/ollama-stream.js';

const POLISH = { title: 'Walka', tldr: 'Drużyna walczyła.', topics: [{ title: 'Atak Torina', points: ['Torin zaatakował potwora.'] }],
  decisions: ['Premia dotyczy głównej ręki.'], openQuestions: [], actionItems: [{ assignee: 'Иван', task: 'Ustalić termin' }] };
const RUSSIAN = { title: 'Битва', tldr: 'Группа сражалась.', topics: [{ title: 'Атака Торина', points: ['Торин атаковал существо.'] }],
  decisions: ['Бонус применяется при главной атаке.'], openQuestions: [], actionItems: [{ assignee: 'Иван', task: 'Обсудить дату' }] };

// Answers with these replies in turn; the last one repeats.
function ollama(replies, options) {
  const prompts = [];
  const summarizer = new OllamaSummarizer('qwen', 'http://x', async (_url, request) => {
    prompts.push(JSON.parse(request.body).messages[0].content);
    const reply = replies[Math.min(prompts.length, replies.length) - 1];
    return ollamaReply({ done_reason: 'stop', message: { content: typeof reply === 'string' ? reply : JSON.stringify(reply) } })();
  }, options);
  return { prompts, summarizer };
}
const quiet = (t) => t.mock.method(console, 'warn', () => {});

test('a text in another alphabet is recognised, names and quotes are not', () => {
  for (const text of ['Атака Торина', 'Rankar атакuєt главной рукой', '討論規則', 'Торин использовал Tasha\'s Laughter']) {
    assert.equal(isInOtherScript(text, 'pl'), true, text);
  }
  for (const text of ['', '12:30 – 100 %', 'Zażółć gęślą jaźń', '𝓣𝓸𝓻𝓲𝓷 zaatakował', 'Napis „Субтитры” to błąd rozpoznawania mowy', 'α i β']) {
    assert.equal(isInOtherScript(text, 'pl'), false, text);
  }
  assert.equal(isInOtherScript('Атака Торина', 'ru'), false);
  assert.equal(isInOtherScript('Discord を使う', 'ja'), false);
  assert.equal(isInOtherScript('會議', 'zh'), false);
  assert.equal(isInOtherScript('Атака Торина', 'auto'), false, 'any language is right');
});

test('the language is repeated after the transcript, where a model still remembers it', async () => {
  const { prompts, summarizer } = ollama([POLISH]);
  await summarizer.summarize('Torin: atak\n'.repeat(1200), { summaryLanguage: 'pl' });
  assert.ok(prompts.length > 2);
  for (const prompt of prompts) assert.ok(prompt.endsWith(languageReminder('pl')), prompt.slice(-80));
  assert.match(languageReminder('pl'), /in Polish/);
  assert.equal(languageReminder('auto'), '');
});

test('a part in another alphabet is translated, and only that part', async (t) => {
  quiet(t);
  const { prompts, summarizer } = ollama([RUSSIAN, POLISH]);
  assert.deepEqual(await summarizer.summarize('Torin: atak', { summaryLanguage: 'pl' }), POLISH);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /Translate.*Polish/s);
  assert.ok(prompts[1].includes('Торин атаковал существо.'));
  const right = ollama([POLISH]);
  await right.summarizer.summarize('Torin: atak', { summaryLanguage: 'pl' });
  assert.equal(right.prompts.length, 1);
});

test('a translation that loses entries or fails does not replace the notes', async (t) => {
  const warn = quiet(t);
  for (const bad of [{ ...POLISH, topics: [] }, 'not json', RUSSIAN]) {
    const { prompts, summarizer } = ollama([RUSSIAN, bad]);
    assert.deepEqual(await summarizer.summarize('Torin: atak', { summaryLanguage: 'pl' }), RUSSIAN);
    assert.equal(prompts.length, 3, 'two attempts');
  }
  const reports = warn.mock.calls.filter((call) => /is not in Polish/.test(call.arguments[0]));
  assert.equal(reports.length, 3, 'once for each');
});

test('an overview in another alphabet is replaced by the overviews of the parts', async () => {
  const { summarizer } = ollama(['Группа сражалась в доме.']);
  const parts = [{ tldr: 'Drużyna weszła do domu.' }, { tldr: 'Drużyna pokonała potwora.' }];
  assert.equal(await summarizer.combineOverviews(parts, { summaryLanguage: 'pl' }), 'Drużyna weszła do domu. Drużyna pokonała potwora.');
});

test('the journal prompt ends with its language, also for entries that are already there', () => {
  const prompt = buildJournalUpdatePrompt({ campaignName: 'C', journal: '## Party\n- Al — a wizard', transcript: 'x', sessionNumber: 2, summaryLanguage: 'pl' });
  assert.match(prompt.slice(prompt.lastIndexOf('</session_material>')), /in Polish.*already in the journal/s);
});

test('a journal update in another alphabet is refused, older entries are not a reason', () => {
  const old = '## Party\n- Торин — воин\n- Al — mag';
  assert.throws(() => checkJournalUpdate(old, `${old}\n- Рankar атакует врага`, 'pl'), /another language/);
  assert.doesNotThrow(() => checkJournalUpdate(old, `${old}\n- Rankar — czarodziej`, 'pl'));
});
