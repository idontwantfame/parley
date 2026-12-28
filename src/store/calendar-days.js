const DAY_MS = 86_400_000;

// Day names ("2026-03-29") in a time zone; an unknown zone means the server's.
function dayFormatter(timeZone) {
  const options = { year: 'numeric', month: '2-digit', day: '2-digit' };
  let format;
  try { format = new Intl.DateTimeFormat('en-US', { ...options, timeZone }); }
  catch { format = new Intl.DateTimeFormat('en-US', options); }
  return (date) => {
    const part = Object.fromEntries(format.formatToParts(date).map(({ type, value }) => [type, value]));
    return `${part.year}-${part.month}-${part.day}`;
  };
}

/**
 * How many of `dates` fall on each of the last `days` calendar days up to `now`
 * in `timeZone`: [{ date, count }], oldest first. The days are counted on the
 * calendar, not in steps of 24 hours, so a clock change neither skips nor
 * repeats one.
 */
export function countPerDay(dates, { days, timeZone, now = Date.now() }) {
  const dayOf = dayFormatter(timeZone);
  const counts = new Map();
  for (const date of dates) {
    const day = dayOf(date);
    counts.set(day, (counts.get(day) ?? 0) + 1);
  }
  const today = Date.parse(`${dayOf(now)}T00:00:00Z`);
  return Array.from({ length: days }, (_, i) => {
    const date = new Date(today - (days - 1 - i) * DAY_MS).toISOString().slice(0, 10);
    return { date, count: counts.get(date) ?? 0 };
  });
}
