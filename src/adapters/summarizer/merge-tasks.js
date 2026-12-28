// Long meetings are summarized in parts, and every part may list the same task
// again. Asking the model which tasks mean the same was tried on a real session:
// it also grouped different ones, and those would have been lost. So a task only
// counts as repeated when another one of the same person contains all its words.
const wordsOf = (text) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
const personOf = ({ assignee }) => (assignee ?? '').trim().toLowerCase();
const containsAll = (words, others) => others.size > 0 && [...others].every((word) => words.has(word));

function isSameTask(a, b) {
  if (personOf(a) !== personOf(b)) return false;
  const [first, second] = [wordsOf(a.task), wordsOf(b.task)];
  return containsAll(first, second) || containsAll(second, first);
}

/** The tasks without repetitions; of each, the version with the most words stays. */
export function mergeSameTasks(items) {
  return items.reduce((kept, item) => {
    const at = kept.findIndex((other) => isSameTask(other, item));
    if (at < 0) return [...kept, item];
    return wordsOf(item.task).size > wordsOf(kept[at].task).size ? kept.with(at, item) : kept;
  }, []);
}
