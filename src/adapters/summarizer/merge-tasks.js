// Long meetings are summarized in parts, and every part may list the same task
// again in other words. The model only says which numbers belong together, so it
// cannot change a task, and tasks without common words are never merged.
const MIN_COMMON_WORDS = 0.5; // share of the words two versions of a task have in common

export const TASK_GROUPS_SCHEMA = {
  type: 'object',
  properties: { groups: { type: 'array', items: { type: 'array', items: { type: 'integer' } } } },
  required: ['groups'],
};

const wordsOf = (text) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
const personOf = ({ assignee }) => (assignee ?? '').trim().toLowerCase();

function mayBeSame(a, b) {
  if (personOf(a) !== personOf(b)) return false;
  const [first, second] = [wordsOf(a.task), wordsOf(b.task)];
  const common = [...first].filter((word) => second.has(word)).length;
  return common * 2 >= (first.size + second.size) * MIN_COMMON_WORDS;
}

const mergePrompt = (items) => `Below is a numbered list of tasks from one meeting. Some are the same task in other words. Return the groups of numbers that mean the same task. Tasks about different things, people or results are not the same. Leave out numbers that belong to no group.

${items.map(({ task }, i) => `${i + 1}. ${task.replace(/\s+/g, ' ')}`).join('\n')}`;

// Which item each one is a repetition of: { index of the repetition: index of the first }.
function repetitions(items, groups) {
  const firstOf = new Map();
  for (const group of Array.isArray(groups) ? groups : []) {
    const members = [...new Set(Array.isArray(group) ? group : [])]
      .filter((n) => Number.isInteger(n) && n >= 1 && n <= items.length && !firstOf.has(n - 1))
      .map((n) => n - 1).sort((a, b) => a - b);
    for (const [at, index] of members.entries()) {
      const first = members.slice(0, at).find((i) => !firstOf.has(i) && mayBeSame(items[i], items[index]));
      if (first !== undefined) firstOf.set(index, first);
    }
  }
  return firstOf;
}

/** `ask(prompt)` resolves to the model's { groups }. Any failure keeps all tasks. */
export async function mergeSameTasks(items, ask) {
  if (!items.some((item, i) => items.slice(0, i).some((other) => mayBeSame(other, item)))) return items;
  let firstOf;
  try {
    firstOf = repetitions(items, (await ask(mergePrompt(items)))?.groups);
  } catch (err) {
    console.warn(`[summarizer] repeated tasks were not merged: ${err.message}`);
    return items;
  }
  return items.flatMap((item, i) => {
    if (firstOf.has(i)) return [];
    const versions = [item, ...items.filter((_, j) => firstOf.get(j) === i)];
    return [versions.reduce((best, version) => (version.task.length > best.task.length ? version : best))];
  });
}
