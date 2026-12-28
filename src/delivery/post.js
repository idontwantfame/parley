import { ChannelType } from 'discord.js';
import { missingTurns, renderNotesChunks } from './discord-notes.js';
import { resolveSummaryLanguage } from '../adapters/summarizer/languages.js';
import { config } from '../config/env.js';
import { QUIET_MESSAGE } from './discord-safe.js';

function meetingLink(base, id) {
  if (!base) return null;
  try {
    const url = new URL(base);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/meetings/${id}`;
    url.search = '';
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

// Posted when a meeting waits for an admin to name the voices on a shared
// microphone, so the channel isn't left expecting notes that never arrive.
export function speakerReviewNotice(meetingId, base = config.notesBaseUrl) {
  const link = meetingLink(base, meetingId);
  return `🎙️ Meeting ${meetingId} is transcribed. An admin needs to name the voices on the shared microphone in Parley before the notes are posted.${link ? `\n${link}` : ''}`;
}

// Posted once, as soon as a speaking turn can't be saved or decoded, so people
// can react while the meeting is still running. The details are in the log.
export function recordingBrokenNotice(meetingId) {
  return `⚠️ I can't record everything in meeting ${meetingId}: some speech could not be saved. Please ask an admin to check the free disk space and Parley's log.`;
}

// Discord rejects thread names over 100 characters (and the post would then
// silently land in the channel instead). "<title> · <date>" for titled notes,
// else "Notes — <channel> <date>". Trim the title or channel name, never the
// date, and never split a surrogate pair.
export const THREAD_NAME_LIMIT = 100;
const THREAD_PREFIX = 'Notes — ';

export function notesThreadName(channelName, startedAt, title = '') {
  const date = /^\d{4}-\d{2}-\d{2}/.test(startedAt || '') ? startedAt.slice(0, 10) : '';
  const [prefix, name, suffix] = title
    ? ['', title, date ? ` · ${date}` : '']
    : [THREAD_PREFIX, channelName || 'meeting', date ? ` ${date}` : ''];
  const room = THREAD_NAME_LIMIT - prefix.length - suffix.length;
  if (name.length <= room) return `${prefix}${name}${suffix}`;
  let trimmed = '';
  for (const char of name) {
    if (trimmed.length + char.length > room - 1) break;
    trimmed += char;
  }
  return `${prefix}${trimmed}…${suffix}`;
}

/** What the Discord post shows: everything, or the title and TL;DR when it links to the full notes. */
export function postedNotes(notes, link) {
  return link ? { title: notes.title, tldr: notes.tldr } : notes;
}

export async function postNotes({ client, meeting, cfg, notes, talktime }) {
  const channelId = cfg.notesChannelId || meeting.channel_id;
  const channel = await client.channels.fetch(channelId).catch(() => null);
  // Throw rather than silently dropping the notes: the pipeline records this as
  // a delivery failure (the meeting is still 'done' with notes in the dashboard)
  // instead of pretending the post succeeded with no trace.
  if (!channel) throw new Error(`Notes channel ${channelId} is unreachable (deleted or missing access).`);
  if (meeting.guild_id && channel.guildId !== meeting.guild_id) {
    throw new Error('The configured notes channel belongs to a different Discord server.');
  }

  const language = resolveSummaryLanguage(cfg);
  const link = meetingLink(config.notesBaseUrl, meeting.id);
  const parts = renderNotesChunks(postedNotes(notes, link), link ? [] : talktime, {
    channelName: meeting.channel_name,
    date: meeting.started_at,
    endedAt: meeting.ended_at,
    summaryLanguage: language,
    missingTurns: missingTurns(meeting),
  });

  let target = channel;
  if (cfg.useThread && channel.type === ChannelType.GuildText) {
    // Fall back to the channel itself if thread creation fails (e.g. missing perms)
    // so the notes are never silently lost.
    target = await channel.threads
      .create({ name: notesThreadName(meeting.channel_name, meeting.started_at, notes.title) })
      .catch(() => channel);
  }
  if (link) {
    const label = language === 'pl' ? 'Pełne notatki w Parley' : 'Full notes in Parley';
    parts.push(`[${label}](<${link}>)`);
  }
  let sent = 0;
  try {
    for (const content of parts) {
      await target.send({ content, ...QUIET_MESSAGE });
      sent++;
    }
  } catch (error) {
    if (!sent) throw error;
    throw new Error(`Discord received ${sent} of ${parts.length} messages. Check the channel before posting again. ${error.message}`, { cause: error });
  }
}
