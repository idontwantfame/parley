// Every question sends a large prompt to the configured model, which can cost
// money or use up the quota that meeting summaries need. One person therefore
// gets a few questions per minute, answered one at a time.
export const QUESTIONS_PER_MINUTE = 5;
const WINDOW_MS = 60_000;

/**
 * start(person) returns { refused } with the reason as text, or { end } to be
 * called once the question was answered or failed. Kept in memory only.
 */
export function createQuestionLimit({ max = QUESTIONS_PER_MINUTE, now = Date.now } = {}) {
  const asked = new Map(); // person -> times of their questions in the last minute
  const running = new Set();

  const forgetOld = (time) => {
    for (const [person, times] of asked) {
      const recent = times.filter((t) => time - t < WINDOW_MS);
      if (recent.length) asked.set(person, recent);
      else asked.delete(person);
    }
  };

  return {
    start(person) {
      const time = now();
      forgetOld(time);
      if (running.has(person)) return { refused: 'Your previous question is still being answered. Try again when the answer is there.' };
      const times = asked.get(person) ?? [];
      if (times.length >= max) {
        const seconds = Math.ceil((times[0] + WINDOW_MS - time) / 1000);
        return { refused: `You can ask ${max} questions per minute. Try again in ${seconds} s.` };
      }
      asked.set(person, [...times, time]);
      running.add(person);
      return { refused: null, end: () => { running.delete(person); } };
    },
  };
}
