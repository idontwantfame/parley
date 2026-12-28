// src/campaign/journal.js
// The campaign journal: one living Markdown document per campaign (party,
// NPCs, places, quests, loot, lore) that the LLM rewrites after each session.
// The session-by-session log is NOT part of it — each session's own notes
// already serve that role — so the document tracks world state and stays
// compact instead of growing with every session.
import { getSummarizer } from '../adapters/summarizer/index.js';
import { isInOtherScript, languageReminder, resolveSummaryLanguage, summaryLanguageInstruction } from '../adapters/summarizer/languages.js';
import { describeSummarizerError } from '../adapters/summarizer/errors.js';
import { getGuildConfig } from '../store/config.js';
import { distinctNames } from '../store/people.js';
import { buildTranscript } from '../pipeline/summarize.js';

export const JOURNAL_SECTIONS = [
  'Party',
  'NPCs',
  'Locations',
  'Quests & Plot Threads',
  'Items & Loot',
  'Lore & World',
  'Open Mysteries',
];

export const EMPTY_JOURNAL = JOURNAL_SECTIONS.map((s) => `## ${s}\n- (nothing yet)`).join('\n\n');

export function buildJournalUpdatePrompt({
  campaignName, journal, transcript, sessionNumber, date, attendees = [], tldr, summaryLanguage, sessionNotesOnly = false, condenseTo = null,
}) {
  const sections = JOURNAL_SECTIONS.map((s) => `## ${s}`).join('\n');
  return `You keep the campaign journal for a tabletop role-playing campaign called "${campaignName}". Below are the CURRENT JOURNAL and the ${sessionNotesOnly ? 'STRUCTURED NOTES' : 'TRANSCRIPT'} of session ${sessionNumber}${date ? ` (${date.slice(0, 10)})` : ''}.

Speakers are labelled with the players' Discord names. One of them is usually the Game Master, who narrates the world and voices the NPCs. Players: ${attendees.join(', ') || 'unknown'}.

Return the COMPLETE updated journal in Markdown, using exactly these sections in this order:
${sections}

Rules:
- Keep everything already in the journal unless this session clearly contradicts or resolves it. Never drop an entry just because it did not come up this session.
- Merge new information into existing entries instead of duplicating them. One bullet per entity, e.g. "- **Name** — who or what they are; relationship to the party; latest status (session ${sessionNumber})."
- Party: map each player to their character (name, ancestry/class, notable traits) when it can be inferred, e.g. "- **Thorin** (played by Alex) — dwarf fighter …". Identify the Game Master here too if clear.
- Mark finished quests "(completed, session N)" and dead characters "(deceased, session N)" instead of deleting them.
- Out-of-character table talk (rules lookups, snacks, scheduling, jokes) does not belong in the journal.
- Speech-to-text garbles fantasy names. When a name in the transcript is clearly an entity already in the journal, use the journal's spelling.
- Preserve uncertainty. Keep disputed or unclear details under Open Mysteries and leave an attribution unknown when several people share one microphone. Never promote a guess from the session notes to a confirmed fact.
- Do not add a session-by-session log; that is kept separately.${condenseTo ? `
- The journal has almost reached its size limit. Condense it to about ${condenseTo} characters: give finished quests, minor NPCs and places the party has left behind one short line each. Keep every section and every fact that can still matter.` : ''}
- Output only the journal Markdown: no preamble, no closing remarks, no code fences.${summaryLanguageInstruction(summaryLanguage).replace('summary', 'journal')}
${tldr ? `\nThis session's summary, for orientation: ${tldr}\n` : ''}
<current_journal>
${journal?.trim() || EMPTY_JOURNAL}
</current_journal>

<session_material>
${transcript}
</session_material>${languageReminder(summaryLanguage)}`;
}

// Models sometimes wrap the document in a fence or add a sentence before it.
export function cleanJournal(raw = '') {
  let text = String(raw).trim();
  const fence = text.match(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n?```$/i);
  if (fence) text = fence[1].trim();
  const firstHeading = text.search(/^## /m);
  if (firstHeading > 0) text = text.slice(firstHeading);
  return text.trim();
}

// Longest journal an automatic update will rewrite: the model has to read and
// write all of it. Ollama's context window is much smaller than the others'.
const JOURNAL_MAX_CHARS = 24_000;
const JOURNAL_MAX_CHARS_OLLAMA = 8500;
const CONDENSE_FROM = 0.8; // of the limit: from here on, updates also shorten the journal
const CONDENSE_TO = 0.7;
const CONTEXT_JOURNAL_CHARS = 3500; // journal background given to the summarizer
const SESSION_MATERIAL_CHARS = 6500; // transcript sent as-is up to this size
const SESSION_NOTES_CHARS = 20_000; // topics of the notes given for a longer session

const headingsOf = (text) => [...String(text || '').matchAll(/^##[ \t]+(.+?)[ \t]*$/gm)].map((m) => m[1]);
const headingKey = (heading) => heading.replace(/\s+/g, ' ').trim().toLowerCase();

// Everything in the journal is given to the model again with the next session, so
// text in a wrong language would spread from here. The bold names of people and
// places may be in any alphabet.
function hasNewTextInOtherScript(previous, next, language) {
  const known = new Set((previous || '').split('\n'));
  return next.split('\n').some((line) => !known.has(line) && isInOtherScript(line.replace(/\*\*.+?\*\*/g, ''), language));
}

// Guard against a model reply that would wipe out the journal: a refusal, an
// error string, or a truncated rewrite. Throws with a readable reason.
export function checkJournalUpdate(previous, next, language) {
  if (!/^## /m.test(next)) {
    throw new Error('The model did not return a journal (no sections found).');
  }
  const prev = (previous || '').trim();
  if (prev.length > 800 && next.length < prev.length * 0.5) {
    throw new Error(`The model's journal was less than half the length of the current one (${next.length} vs ${prev.length} characters), so it was rejected to avoid losing notes.`);
  }
  // A reply cut off mid-way loses whole trailing sections while staying long
  // enough to pass the length check.
  const kept = new Set(headingsOf(next).map(headingKey));
  const missing = headingsOf(prev).filter((h) => !kept.has(headingKey(h)));
  if (missing.length) {
    throw new Error(`The model's journal is missing ${missing.map((h) => `"${h}"`).join(', ')} from the current one (the reply was probably cut off), so it was rejected to avoid losing notes.`);
  }
  if (hasNewTextInOtherScript(prev, next, language)) {
    throw new Error('The model wrote a part of the journal in another language, so it was rejected. Run Update journal again.');
  }
}

const OMITTED_ENTRIES = '- … (more entries not shown)';

// A section cut to whole lines; the heading always stays.
function clipSection(section, limit) {
  if (section.length <= limit) return section;
  const [heading, ...lines] = section.split('\n');
  const kept = [heading];
  let used = heading.length + 1 + OMITTED_ENTRIES.length;
  for (const line of lines) {
    if (used + line.length + 1 > limit) break;
    kept.push(line);
    used += line.length + 1;
  }
  return [...kept, OMITTED_ENTRIES].join('\n');
}

// How many characters of `budget` each text may use: short texts stay complete,
// long ones share what is left.
function fairShares(texts, budget) {
  const shares = new Array(texts.length);
  let remaining = budget;
  const shortestFirst = texts.map((_, i) => i).sort((a, b) => texts[a].length - texts[b].length);
  shortestFirst.forEach((index, rank) => {
    shares[index] = Math.min(texts[index].length, Math.floor(remaining / (texts.length - rank)));
    remaining -= shares[index];
  });
  return shares;
}

/**
 * The journal cut to about `budget` characters for a prompt without dropping
 * whole sections or cutting an entry in half: every '## ' section keeps its
 * heading, small sections stay complete and large ones share what is left,
 * losing their last entries.
 */
export function trimJournal(journal, budget) {
  const text = (journal || '').trim();
  if (text.length <= budget) return text;
  const sections = text.split(/\n+(?=## )/).map((s) => s.trim()).filter(Boolean);
  const limits = fairShares(sections, budget - 2 * (sections.length - 1));
  return sections.map((section, i) => clipSection(section, limits[i])).join('\n\n');
}

// One update at a time per campaign: two sessions finishing together must not
// both read the old journal and overwrite each other's additions.
const locks = new Map();
export function withCampaignLock(campaignId, fn) {
  const prev = locks.get(campaignId) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  locks.set(campaignId, tail);
  tail.then(() => { if (locks.get(campaignId) === tail) locks.delete(campaignId); });
  return run;
}

// The journal to give the summarizer as background for a session, if any.
export function campaignContextFor(db, meeting) {
  if (!meeting?.campaign_id) return undefined;
  const journal = db.getCampaign(meeting.campaign_id)?.journal;
  return trimJournal(journal, CONTEXT_JOURNAL_CHARS) || undefined;
}

function toPipelineUtterances(rows) {
  return rows.map((u) => ({
    userId: u.user_id, displayName: u.display_name, startMs: u.start_ms, endMs: u.end_ms, text: u.text,
  }));
}

// The start and the end of a long transcript, cut at line boundaries.
function clipMiddle(text, budget) {
  const marker = '\n[… the middle of this session is omitted …]\n';
  const half = Math.floor((budget - marker.length) / 2);
  const head = text.slice(0, half);
  const tail = text.slice(-half);
  return `${head.slice(0, head.lastIndexOf('\n') + 1 || head.length).trimEnd()}${marker}${tail.slice(tail.indexOf('\n') + 1)}`;
}

// Cut after a whole word.
function clipText(text, limit) {
  if (text.length <= limit) return text;
  const cut = text.slice(0, Math.max(0, limit - 1));
  return `${cut.slice(0, cut.lastIndexOf(' ') + 1 || cut.length).trimEnd()}…`;
}

function topicLines(topics) {
  const lines = topics.map(({ title, points }) => `- ${title}: ${(points ?? []).join(' ')}`);
  const shares = fairShares(lines, SESSION_NOTES_CHARS - lines.length); // one line end each
  return lines.map((line, i) => clipText(line, shares[i])).join('\n');
}

function boundedSessionMaterial(utterances, notes, attendees) {
  const transcript = buildTranscript(toPipelineUtterances(utterances), attendees);
  if (transcript.length <= SESSION_MATERIAL_CHARS) return { transcript };
  const topics = notes?.topics ?? [];
  // No structured notes to condense (e.g. a schema-less model returned none):
  // the opening and the ending of the session still beat skipping it forever.
  if (!topics.length) return { transcript: clipMiddle(transcript, SESSION_MATERIAL_CHARS) };
  return { sessionNotesOnly: true, transcript: topicLines(topics) };
}

function journalLimit({ summarizerProvider, summarizerFallbackProvider }) {
  return [summarizerProvider, summarizerFallbackProvider].includes('ollama') ? JOURNAL_MAX_CHARS_OLLAMA : JOURNAL_MAX_CHARS;
}

function checkJournalSize(journal, limit) {
  if (!(journal?.length > limit)) return;
  throw new Error(`The journal is too long for an automatic update (${journal.length} characters; the limit is ${limit}). Shorten it on the Campaigns page, e.g. by condensing finished quests and minor NPCs, then click Update journal.`);
}

function journalErrorReason(err, cfg) {
  return err.userMessage || (err.status ? describeSummarizerError(err, cfg.summarizerProvider) : err.message);
}

// What folding a session needs, or why it is skipped.
function foldTarget(db, meetingId, draft) {
  const meeting = db.getMeeting(meetingId);
  if (!meeting?.campaign_id) return { skipped: 'not in a campaign' };
  if (!draft && meeting.journaled_at) return { skipped: 'already in the journal' };
  const campaign = db.getCampaign(meeting.campaign_id);
  if (!campaign) return { skipped: 'campaign not found' };
  const utterances = db.listUtterances(meetingId);
  if (utterances.length === 0) return { skipped: 'no transcript' };
  return { meeting, campaign, utterances };
}

// Fold one finished session into its campaign's journal (caller holds the lock).
async function foldIntoJournal(db, { meeting, campaign, utterances }, { cfg, summarizer, draft, sessions }) {
  const session = (sessions ?? db.listCampaignSessions(campaign.id)).find((s) => s.id === meeting.id);
  const previous = draft ? draft.journal : campaign.journal;
  const limit = journalLimit(cfg);
  checkJournalSize(previous, limit);
  const attendees = db.listAttendees(meeting.id);
  const prompt = buildJournalUpdatePrompt({
    campaignName: campaign.name,
    journal: previous,
    ...boundedSessionMaterial(utterances, session?.notes, attendees),
    sessionNumber: session?.number ?? '?',
    date: meeting.started_at,
    attendees: distinctNames(attendees),
    tldr: session?.notes?.tldr,
    summaryLanguage: resolveSummaryLanguage(cfg),
    condenseTo: previous?.length > limit * CONDENSE_FROM ? Math.round(limit * CONDENSE_TO) : null,
  });
  const language = resolveSummaryLanguage(cfg);
  const ask = async () => cleanJournal(await summarizer.ask(prompt, { answerChars: limit }));
  let next = await ask();
  // A small model slips into another language now and then, rarely twice.
  if (hasNewTextInOtherScript(previous, next, language)) next = await ask();
  checkJournalUpdate(previous, next, language);
  if (db.getCampaign(campaign.id)?.journal !== campaign.journal || db.getMeeting(meeting.id)?.campaign_id !== campaign.id) {
    throw new Error('The journal or session changed during the update. Run Update journal again.');
  }
  if (draft) {
    draft.journal = next;
    draft.meetingIds.push(meeting.id);
  } else {
    db.setCampaignJournal(campaign.id, next);
    db.markJournaled(meeting.id);
  }
  return { updated: true, campaignId: campaign.id };
}

/**
 * Fold one finished session into its campaign's journal. A no-op (returns
 * { skipped }) for meetings outside a campaign or already folded in. While it
 * runs campaigns.journal_status is 'updating'; a failure is recorded there as
 * 'error' so it shows on the Campaigns page instead of only in the log.
 */
export function foldMeetingIntoJournal(db, meetingId, { cfg, summarizer, env } = {}) {
  const meeting = db.getMeeting(meetingId);
  if (!meeting?.campaign_id) return Promise.resolve({ skipped: 'not in a campaign' });
  const c = cfg || getGuildConfig(db, meeting.guild_id);
  return withCampaignLock(meeting.campaign_id, async () => {
    const target = foldTarget(db, meetingId, null);
    if (target.skipped) return target;
    const campaignId = target.campaign.id;
    db.setJournalStatus(campaignId, 'updating');
    try {
      const result = await foldIntoJournal(db, target, { cfg: c, summarizer: summarizer || getSummarizer(c, env) });
      db.setJournalStatus(campaignId, 'idle');
      return result;
    } catch (err) {
      db.setJournalStatus(campaignId, 'error', journalErrorReason(err, c));
      throw err;
    }
  });
}

function commitRebuild(db, campaignId, draft) {
  db.sql.exec('BEGIN');
  try {
    db.setCampaignJournal(campaignId, draft.journal);
    db.clearJournaled(campaignId);
    for (const id of draft.meetingIds) db.markJournaled(id);
    db.sql.exec('COMMIT');
  } catch (error) {
    db.sql.exec('ROLLBACK');
    throw error;
  }
}

// Fold pending sessions oldest first, stopping at the first failure (order
// matters: each fold builds on the previous journal). Folds before a failure
// are kept, except in a rebuild, which commits all or nothing.
async function foldPending(db, campaignId, { rebuild, cfg, summarizer }) {
  const draft = rebuild ? { journal: null, meetingIds: [] } : null;
  const sessions = db.listCampaignSessions(campaignId);
  const pending = sessions.filter((m) => m.status === 'done' && (rebuild || !m.journaled_at));
  let folded = 0;
  for (const m of pending) {
    try {
      const r = await foldUnlocked(db, m.id, { cfg, summarizer, draft, sessions });
      if (r.updated) folded++;
    } catch (error) {
      const progress = rebuild
        ? `The rebuild stopped at session ${m.number} and the journal was left unchanged`
        : `Updated the journal with ${folded} of ${pending.length} sessions; session ${m.number} failed`;
      return { folded, error, reason: `${progress}: ${journalErrorReason(error, cfg)}` };
    }
  }
  if (draft?.meetingIds.length) commitRebuild(db, campaignId, draft);
  return { folded };
}

function foldUnlocked(db, meetingId, opts) {
  const target = foldTarget(db, meetingId, opts.draft);
  return target.skipped ? Promise.resolve(target) : foldIntoJournal(db, target, opts);
}

/**
 * Fold every finished session that isn't in the journal yet, oldest first.
 * With rebuild, start over from an empty journal (hand edits are lost).
 * Tracks progress in campaigns.journal_status so the UI can show it.
 */
export function catchUpJournal(db, campaignId, { rebuild = false, cfg, summarizer, env } = {}) {
  const campaign = db.getCampaign(campaignId);
  if (!campaign) return Promise.reject(new Error('campaign not found'));
  const c = cfg || getGuildConfig(db, campaign.guild_id);
  db.setJournalStatus(campaignId, 'updating');
  return withCampaignLock(campaignId, async () => {
    // An automatic fold queued ahead of this one may have reset the status.
    db.setJournalStatus(campaignId, 'updating');
    let result;
    try {
      result = await foldPending(db, campaignId, { rebuild, cfg: c, summarizer: summarizer || getSummarizer(c, env) });
    } catch (err) {
      db.setJournalStatus(campaignId, 'error', journalErrorReason(err, c));
      throw err;
    }
    if (result.error) {
      db.setJournalStatus(campaignId, 'error', result.reason);
      throw result.error;
    }
    db.setJournalStatus(campaignId, 'idle');
    return { folded: result.folded };
  });
}
