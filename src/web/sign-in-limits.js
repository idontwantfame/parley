// Limits around password sign-in, besides the per-account limiter in auth.js.

export const ADDRESS_FAILURES = 30;
export const ADDRESS_WINDOW_MS = 15 * 60_000;

const CHECKS_AT_ONCE = 2;
const CHECKS_WAITING = 20;

/**
 * Lets two password checks run at a time and a few wait. A check keeps one of
 * Node's four worker threads busy, and recordings are written to disk by the
 * same threads. Ask isFull() before run(), and refuse the request if it is.
 */
export function createCheckGate({ atOnce = CHECKS_AT_ONCE, waiting: maxWaiting = CHECKS_WAITING } = {}) {
  const waiting = [];
  let running = 0;
  return {
    isFull: () => running >= atOnce && waiting.length >= maxWaiting,
    async run(check) {
      if (running >= atOnce) {
        await new Promise((resolve) => waiting.push(resolve)); // takes over a finished check's place
      } else {
        running += 1;
      }
      try {
        return await check();
      } finally {
        const next = waiting.shift();
        if (next) next();
        else running -= 1;
      }
    },
  };
}
