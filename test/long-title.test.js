import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OllamaSummarizer } from '../src/adapters/summarizer/ollama.js';
import { ollamaReply } from './helpers/ollama-stream.js';

const LONG = `FIRST${'a'.repeat(9000)}LAST`; // two parts
const isTitleRequest = (prompt) => prompt.includes('Write a title');

// Summarizes LONG. `title` answers the title request; `partTitles` name the parts.
async function summarizeLong({ title, partTitles = ['Small talk', 'The last fight'], language = 'pl' }) {
  const titleRequests = [];
  const summarizer = new OllamaSummarizer('m', 'http://x', async (_url, request) => {
    const body = JSON.parse(request.body);
    const prompt = body.messages[0].content;
    if (isTitleRequest(prompt)) {
      titleRequests.push(prompt);
      return title();
    }
    if (!body.format) return ollamaReply({ done_reason: 'stop', message: { content: 'They searched the house and beat the monster.' } })();
    const notes = {
      title: partTitles[prompt.includes('LAST') ? 1 : 0], tldr: 'Something happened.',
      topics: [], decisions: [], openQuestions: [], actionItems: [],
    };
    return ollamaReply({ message: { content: JSON.stringify(notes) } })();
  });
  const notes = await summarizer.summarize(LONG, { summaryLanguage: language });
  return { notes, titleRequests };
}

const replies = (content) => ollamaReply({ done_reason: 'stop', message: { content } });

test('the title of a long meeting is written from the overview of the whole meeting', async () => {
  const { notes, titleRequests } = await summarizeLong({ title: replies('Podziemia i walka z potworem') });
  assert.equal(notes.title, 'Podziemia i walka z potworem');
  assert.equal(titleRequests.length, 1);
  assert.match(titleRequests[0], /They searched the house and beat the monster\./);
  assert.match(titleRequests[0], /in Polish/);
});

test('quotes, Markdown and a full stop around the title are removed', async () => {
  for (const reply of ['„Walka z potworem”', '**Walka z potworem**', '# Walka z potworem.', '"Walka z potworem"\n\nThis title names the fight.']) {
    const { notes } = await summarizeLong({ title: replies(reply) });
    assert.equal(notes.title, 'Walka z potworem', reply);
  }
});

test('an unusable title leaves the title of the first part', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  for (const reply of ['', 'Битва с чудовищем', `Walka ${'bardzo '.repeat(30)}długa`]) {
    const { notes } = await summarizeLong({ title: replies(reply) });
    assert.equal(notes.title, 'Small talk', reply);
  }
  assert.equal(warn.mock.callCount(), 3);
});

test('a failed title request does not lose the notes', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const { notes } = await summarizeLong({ title: async () => ({ ok: false, status: 400, text: async () => 'bad request' }) });
  assert.equal(notes.title, 'Small talk');
  assert.equal(notes.tldr, 'They searched the house and beat the monster.');
  assert.equal(warn.mock.callCount(), 1);
});

test('no title is asked for when the summary prompt leaves it out', async () => {
  const { notes, titleRequests } = await summarizeLong({ title: replies('Unwanted'), partTitles: ['', ''] });
  assert.equal(notes.title, '');
  assert.equal(titleRequests.length, 0);
});
