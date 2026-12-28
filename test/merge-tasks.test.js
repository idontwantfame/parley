// A long session is summarized in parts, and each part lists the same task again
// in other words. The model names the ones that are the same; nothing it says
// can change a task or remove a different one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeSameTasks } from '../src/adapters/summarizer/merge-tasks.js';
import { OllamaSummarizer } from '../src/adapters/summarizer/ollama.js';
import { ollamaReply } from './helpers/ollama-stream.js';

const CARDS = [
  { assignee: 'Rankar', task: 'Zaktualizować karty postaci po awansie.' },
  { assignee: 'Rankar', task: 'Ustalić termin kolejnej sesji.' },
  { assignee: 'Rankar', task: 'Zaktualizować kartę postaci po awansie na poziom 2.' },
  { assignee: 'Torin', task: 'Zaktualizować karty postaci po awansie.' },
];
const answer = (groups) => async () => ({ groups });

test('tasks of one person that mean the same become the most detailed one', async () => {
  let prompt;
  const merged = await mergeSameTasks(CARDS, async (text) => { prompt = text; return { groups: [[1, 3, 4]] }; });
  assert.deepEqual(merged, [CARDS[2], CARDS[1], CARDS[3]], 'in the place of the first, and per person');
  assert.ok(prompt.includes('3. Zaktualizować kartę postaci po awansie na poziom 2.'));
  assert.equal(CARDS.length, 4, 'the input is left alone');
});

test('tasks with hardly a word in common are never merged, whatever the model says', async () => {
  assert.deepEqual(await mergeSameTasks(CARDS, answer([[1, 2, 3, 4]])), [CARDS[2], CARDS[1], CARDS[3]]);
});

test('an unusable answer changes nothing', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  for (const groups of [undefined, 'x', [[1]], [[0, 9]], [['1', '3']], [[1.5, 3]], [null]]) {
    assert.deepEqual(await mergeSameTasks(CARDS, answer(groups)), CARDS, JSON.stringify(groups));
  }
  assert.deepEqual(await mergeSameTasks(CARDS, async () => { throw new Error('connection lost'); }), CARDS);
  assert.match(warn.mock.calls.at(-1).arguments[0], /connection lost/);
});

test('without repeated words there is nothing to ask', async () => {
  const never = async () => assert.fail('asked');
  assert.deepEqual(await mergeSameTasks([], never), []);
  assert.deepEqual(await mergeSameTasks(CARDS.slice(0, 2), never), CARDS.slice(0, 2));
  assert.deepEqual(await mergeSameTasks([CARDS[0], CARDS[3]], never), [CARDS[0], CARDS[3]]);
});

test('Ollama merges the tasks of a long meeting, and does not ask for a short one', async () => {
  const notes = (task) => ({ title: 'T', tldr: 'Drużyna idzie dalej.', topics: [], decisions: [], openQuestions: [], actionItems: [{ assignee: 'Rankar', task }] });
  let part = 0;
  const prompts = [];
  const summarizer = new OllamaSummarizer('m', 'http://x', async (_url, request) => {
    const { messages, format } = JSON.parse(request.body);
    prompts.push(messages[0].content);
    const content = format?.properties?.groups ? { groups: [[1, 2]] } : notes(part++ ? CARDS[2].task : CARDS[0].task);
    return ollamaReply({ message: { content: format ? JSON.stringify(content) : 'Drużyna idzie dalej.' } })();
  });
  const long = await summarizer.summarize('[00:01] Rankar: Idziemy dalej korytarzem.\n'.repeat(400), {});
  assert.deepEqual(long.actionItems, [CARDS[2]]);
  prompts.length = 0;
  await summarizer.summarize('[00:01] Rankar: Idziemy.', {});
  assert.equal(prompts.length, 1);
});
