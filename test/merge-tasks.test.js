// A long session is summarized in parts, and each part lists the same task again.
// A repeated task is a blemish, a lost one is damage: only clear repetitions go.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeSameTasks } from '../src/adapters/summarizer/merge-tasks.js';
import { OllamaSummarizer } from '../src/adapters/summarizer/ollama.js';
import { ollamaReply } from './helpers/ollama-stream.js';

const by = (assignee, ...tasks) => tasks.map((task) => ({ assignee, task }));

test('a task that says no more than another one of the same person is left out', () => {
  const items = by('Rankar', 'Zaktualizować karty postaci po awansie.', 'Ustalić termin sesji.', 'Zaktualizować karty postaci po awansie na poziom 2.', 'zaktualizować karty postaci');
  assert.deepEqual(mergeSameTasks(items), [items[2], items[1]], 'the most detailed one stays, in the place of the first');
  assert.equal(items.length, 4, 'the input is left alone');
});

test('similar tasks about different things all stay', () => {
  // A model that was asked to find the repetitions put these into one group.
  const items = by('FSK Ziutek', 'Zaktualizować karty postaci po awansie na poziom 2.', 'Zaktualizować karty postaci po otrzymaniu nowych przedmiotów.',
    'Przygotować materiały do opisania Traumaturgi.', 'Przygotować materiały do opisania cienistych postaci i ich właściwości.', 'Send the report to Anna', 'Send the report to Tom');
  assert.deepEqual(mergeSameTasks(items), items);
});

test('the same task of two people stays with both', () => {
  const items = [...by('Rankar', 'Zapisać się na sesję.'), ...by('Torin', 'Zapisać się na sesję.'), { task: 'Zapisać się na sesję.' }];
  assert.deepEqual(mergeSameTasks(items), items);
  assert.equal(mergeSameTasks([...items, ...by('rankar ', 'zapisać się na sesję')]).length, 3, 'spelling of the name does not matter');
});

test('tasks without words are not taken for repetitions', () => {
  const items = by('Al', '???', 'Call Bo', '!!!');
  assert.deepEqual(mergeSameTasks(items), items);
  assert.deepEqual(mergeSameTasks([]), []);
});

test('the notes of a long meeting have no repeated tasks, without another request', async () => {
  const tasks = ['Zaktualizować karty postaci po awansie.', 'Zaktualizować karty postaci po awansie na poziom 2.'];
  let part = 0;
  const formats = [];
  const summarizer = new OllamaSummarizer('m', 'http://x', async (_url, request) => {
    const { format } = JSON.parse(request.body);
    if (!format) return ollamaReply({ message: { content: 'Drużyna idzie dalej.' } })();
    formats.push(format);
    const notes = { title: 'T', tldr: 'Drużyna idzie dalej.', topics: [], decisions: [], openQuestions: [], actionItems: by('Rankar', tasks[part++ ? 1 : 0]) };
    return ollamaReply({ message: { content: JSON.stringify(notes) } })();
  });
  const notes = await summarizer.summarize('[00:01] Rankar: Idziemy dalej korytarzem.\n'.repeat(400), {});
  assert.deepEqual(notes.actionItems, by('Rankar', tasks[1]));
  assert.equal(formats.length, part);
  assert.ok(formats.every((format) => format.properties.tldr));
});
