// Notes in the language that is set: a small model that reads a long prompt can
// slip into another one, for some parts of a meeting only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isInOtherScript, languageReminder } from '../src/adapters/summarizer/languages.js';
import { OllamaSummarizer } from '../src/adapters/summarizer/ollama.js';
import { translateNotes } from '../src/adapters/summarizer/translate-notes.js';
import { buildJournalUpdatePrompt, checkJournalUpdate, foldMeetingIntoJournal } from '../src/campaign/journal.js';
import { openDb } from '../src/store/db.js';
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

const LINES = ['1. Walka', '2. Drużyna walczyła.', '3. Atak Torina', '4. Torin zaatakował potwora.', '5. Premia dotyczy głównej ręki.', '6. Ustalić termin'];

test('texts in another alphabet are translated, and only those', async (t) => {
  quiet(t);
  const mixed = { ...RUSSIAN, tldr: POLISH.tldr, decisions: POLISH.decisions };
  const { prompts, summarizer } = ollama([mixed, ['1. Walka', '2. Atak Torina', '3) Torin zaatakował potwora.', '4. Ustalić termin'].join('\n')]);
  assert.deepEqual(await summarizer.summarize('Torin: atak', { summaryLanguage: 'pl' }), POLISH, 'the assignee keeps the name');
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /Translate each line to Polish/);
  assert.ok(prompts[1].includes('3. Торин атаковал существо.'));
  assert.ok(!prompts[1].includes(POLISH.tldr));
  const right = ollama([POLISH]);
  await right.summarizer.summarize('Torin: atak', { summaryLanguage: 'pl' });
  assert.equal(right.prompts.length, 1);
});

test('what one attempt leaves out is asked for again, on its own', async (t) => {
  const warn = quiet(t);
  const { prompts, summarizer } = ollama([RUSSIAN, [...LINES.slice(0, 4), '5. Бонус применяется'].join('\n'), '1. Premia dotyczy głównej ręki.\n2. Ustalić termin']);
  assert.deepEqual(await summarizer.summarize('Torin: atak', { summaryLanguage: 'pl' }), POLISH);
  assert.ok(prompts[2].includes('1. Бонус применяется при главной атаке.\n2. Обсудить дату'));
  assert.equal(warn.mock.callCount(), 0);
});

test('a failed translation loses nothing: good lines count, the rest stays and is reported', async (t) => {
  const warn = quiet(t);
  const { prompts, summarizer } = ollama([RUSSIAN, `${LINES[0]}\n99. Coś innego\nSorry`]);
  assert.deepEqual(await summarizer.summarize('Torin: atak', { summaryLanguage: 'pl' }), { ...RUSSIAN, title: 'Walka', tldr: 'Walka' });
  assert.equal(prompts.length, 3, 'two attempts');
  assert.match(warn.mock.calls[0].arguments[0], /4 text.*not in Polish/);
  const down = await translateNotes(RUSSIAN, 'pl', async () => { throw new Error('connection lost'); });
  assert.deepEqual(down, RUSSIAN);
});

test('an overview in another alphabet is replaced by the overviews of the parts', async () => {
  const { summarizer } = ollama(['Группа сражалась в доме.']);
  const parts = [{ tldr: 'Drużyna weszła do domu.' }, { tldr: 'Drużyna pokonała potwora.' }];
  assert.equal(await summarizer.combineOverviews(parts, { summaryLanguage: 'pl' }), 'Drużyna weszła do domu. Drużyna pokonała potwora.');
});

test('the journal prompt ends with its language', () => {
  const prompt = buildJournalUpdatePrompt({ campaignName: 'C', journal: '## Party\n- Al — a wizard', transcript: 'x', sessionNumber: 2, summaryLanguage: 'pl' });
  assert.ok(prompt.endsWith(`</session_material>${languageReminder('pl')}`));
});

test('a journal update in another alphabet is refused, older entries are not a reason', () => {
  const old = '## Party\n- Торин — воин\n- Al — mag';
  assert.throws(() => checkJournalUpdate(old, `${old}\n- Рankar атакует врага`, 'pl'), /another language/);
  assert.doesNotThrow(() => checkJournalUpdate(old, `${old}\n- Rankar — czarodziej`, 'pl'));
});

test('a journal that comes back in another alphabet is asked for once more', async () => {
  const update = async (...replies) => {
    const db = openDb(':memory:');
    const campaignId = db.createCampaign({ guildId: 'g', name: 'C' });
    const id = db.createMeeting({ guildId: 'g', channelId: 'c', channelName: 'x', startedAt: '2026-03-04T05:06:07Z' });
    db.addUtterance({ meetingId: id, userId: 'u', displayName: 'Al', startMs: 1, endMs: 2, text: 'Odpoczywamy.' });
    db.setMeetingStatus(id, 'done');
    db.setMeetingCampaign(id, campaignId);
    let asked = 0;
    const summarizer = { ask: async () => replies[asked++] };
    await foldMeetingIntoJournal(db, id, { cfg: { summarizerProvider: 'ollama', summaryLanguage: 'pl' }, summarizer }).catch(() => {});
    const { journal, journal_status: status } = db.getCampaign(campaignId);
    return { asked, journal, status };
  };
  const [chinese, polish] = ['## Party\n- **Torin** — 战士，人类，以其勇敢著称', '## Party\n- **Torin** — wojownik'];
  assert.deepEqual(await update(chinese, polish), { asked: 2, journal: polish, status: 'idle' });
  const refused = await update(chinese, chinese);
  assert.deepEqual([refused.asked, refused.journal || null, refused.status], [2, null, 'error']);
});

test('a half-translated text still counts as another alphabet, a foreign name in a sentence does not', async (t) => {
  quiet(t);
  assert.ok(isInOtherScript('Rankar atakuje главной рукой', 'pl'));
  assert.ok(isInOtherScript('Атака Cassian Voss', 'pl'));
  assert.ok(!isInOtherScript('Ustalono z Юрием, że spotkanie odbędzie się w piątek.', 'pl'));
  const replies = ['1. Rankar atakuje главной рукой', '1. Rankar atakuje główną ręką'];
  const notes = { ...POLISH, title: 'Rankar атакует главной рукой' };
  const fixed = await translateNotes(notes, 'pl', async () => replies.shift());
  assert.equal(fixed.title, 'Rankar atakuje główną ręką', 'the half translation was not accepted');
});

test('a journal entry about somebody with a foreign name is not refused', () => {
  const journal = '## Party\n- **Юрий Иванов** — kupiec';
  assert.doesNotThrow(() => checkJournalUpdate('', journal, 'pl'));
  assert.throws(() => checkJournalUpdate('', '## Party\n- **Torin** — 战士，人类，以其勇敢著称', 'pl'), /another language/);
});
