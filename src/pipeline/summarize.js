import { personOf, speakerIdentities } from '../store/people.js';
import { isInventedLine } from './invented-lines.js';

export function formatMs(ms) {
  const total = Math.floor(ms / 1000);
  const mm = String(Math.floor(total / 60)).padStart(2, '0');
  const ss = String(total % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

// Stored transcripts are sentence-level (so lines can seek the recording).
// For prompts, back-to-back lines from one speaker are merged into a turn so
// the model isn't handed a timestamp and name on every sentence.
export const TURN_MERGE_GAP_MS = 2000;

function mergeTurns(sorted, identify) {
  const turns = [];
  for (const line of sorted) {
    const u = { ...line, displayName: identify(line).name };
    const last = turns[turns.length - 1];
    if (last && last.displayName === u.displayName && u.startMs - last.endMs <= TURN_MERGE_GAP_MS) {
      turns[turns.length - 1] = { ...last, endMs: Math.max(last.endMs, u.endMs), text: `${last.text} ${u.text}` };
    } else {
      turns.push(u);
    }
  }
  return turns;
}

// `attendees` (rows) are everyone who was there. With them, people of one name get
// the same numbers here as in the attendee list, also if one of them never spoke.
const identitiesIn = (utterances, attendees) => speakerIdentities([...utterances, ...attendees.map(personOf)]);

// Lines that speech recognition made up from noise only mislead the model. They stay
// in the stored transcript, and here too when a meeting has nothing else.
function withoutInvented(lines) {
  const spoken = lines.filter(({ text }) => !isInventedLine(text));
  return spoken.length ? spoken : lines;
}

export function buildTranscript(utterances, attendees = []) {
  if (!utterances.length) return '';
  const sorted = [...utterances].sort((a, b) => a.startMs - b.startMs);
  const origin = sorted[0].startMs;
  return mergeTurns(withoutInvented(sorted), identitiesIn(sorted, attendees))
    .map((u) => `[${formatMs(u.startMs - origin)}] ${u.displayName}: ${u.text}`)
    .join('\n');
}

export function computeTalkTime(utterances, attendees = []) {
  const identify = identitiesIn(utterances, attendees);
  const by = new Map();
  for (const u of utterances) {
    const { userId, name } = identify(u);
    const cur = by.get(name) || { userId, displayName: name, ms: 0, words: 0 };
    cur.ms += Math.max(0, u.endMs - u.startMs);
    cur.words += u.text.trim() ? u.text.trim().split(/\s+/).length : 0;
    by.set(name, cur);
  }
  const stats = [...by.values()];
  const totalMs = stats.reduce((s, x) => s + x.ms, 0) || 1;
  for (const s of stats) s.pct = Math.round((s.ms / totalMs) * 100);
  return stats.sort((a, b) => b.ms - a.ms);
}
