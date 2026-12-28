// Audio of meetings that failed or wait for speaker names is kept so they can be
// retried, but not forever (FAILED_AUDIO_RETENTION_DAYS; 0 keeps it). A recording
// that was kept on purpose stays at least as long as those of finished meetings
// (AUDIO_RETENTION_DAYS, `keptDays`).

const DAY_MS = 86_400_000;
const WAITING_STATUSES = new Set(['speaker_review', 'transcription_failed', 'summary_failed']);
// When this rule first ran here. Older meetings get the full window from then
// on, so an upgrade never deletes audio at once.
const RULE_SINCE = 'failed_audio_retention_since';

function ruleSince(db, now) {
  db.sql.prepare('INSERT OR IGNORE INTO app_settings (key, value) VALUES (?, ?)').run(RULE_SINCE, new Date(now).toISOString());
  return Date.parse(db.sql.prepare('SELECT value FROM app_settings WHERE key = ?').get(RULE_SINCE).value);
}

/** When the audio of this meeting may be deleted (ISO), or null if this rule does not apply. */
export function failedAudioExpiresAt(db, meeting, { days, keptDays = 0, now = Date.now() }) {
  const since = ruleSince(db, now);
  if (!days || !WAITING_STATUSES.has(meeting.status)) return null;
  if (meeting.audio_retained && !keptDays) return null;
  const ended = Date.parse(meeting.ended_at ?? meeting.started_at) || 0;
  // An old meeting can fail today, in a merge or a retry.
  const failed = Date.parse(meeting.status_at) || 0;
  const keptUntil = meeting.audio_retained ? ended + keptDays * DAY_MS : 0;
  return new Date(Math.max(Math.max(since, ended, failed) + days * DAY_MS, keptUntil)).toISOString();
}
