// Merge meetings that belong together (e.g. a session split by a restart) into
// one, then summarize the combined transcript again.
import { config as env } from '../config/env.js';
import { getGuildConfig } from '../store/config.js';
import { removeMeetingArtifacts } from '../store/meeting-retention.js';
import { autoExportMeeting } from '../delivery/meeting-export.js';
import { withMeetingProgress } from './progress.js';
import { retryEligible, retryPlan, summarizeStored } from './retry.js';

export const PENDING_RETRY_MERGE =
  "Retry this meeting's transcription before merging (some speakers' audio is still waiting to be transcribed).";
export const PENDING_REVIEW_MERGE = 'Name the speakers of every selected meeting before merging.';
export const PENDING_JOURNAL_MERGE =
  'Some of these meetings are in the campaign journal and some are not. Add them all to the campaign, update its journal, then merge.';

// Would a retry re-transcribe this meeting from the PCM still on disk?
function awaitsRetranscription(db, meeting, dataDir) {
  const plan = retryPlan(db, meeting.id, { dataDir });
  return plan.action === 'retranscribe' && retryEligible(meeting, plan);
}

// One "in the journal" mark can't describe a mix of folded and unfolded text:
// the unfolded part would never reach the journal.
function isPartlyJournaled(target, sources) {
  if (!target.campaign_id) return false;
  const inJournal = [target, ...sources].map((m) => m.campaign_id === target.campaign_id && !!m.journaled_at);
  return inJournal.includes(true) && inJournal.includes(false);
}

/** Why these (idle) meetings can't be merged yet, or null. */
export function mergeRefusal(db, target, sources, { dataDir = env.dataDir } = {}) {
  const all = [target, ...sources];
  // The merge deletes the audio needed to tell the voices apart.
  if (all.some((m) => m.status === 'speaker_review')) return PENDING_REVIEW_MERGE;
  // A retry would rebuild the target's transcript from its own PCM only (and
  // a source's PCM is deleted by the merge), so merged lines would be lost.
  if (all.some((m) => awaitsRetranscription(db, m, dataDir))) return PENDING_RETRY_MERGE;
  if (isPartlyJournaled(target, sources)) return PENDING_JOURNAL_MERGE;
  return null;
}

/**
 * Merge `sources` into `target` and replace its notes. Resolves { merged,
 * error }: the merge itself is permanent, so when only the new summary fails,
 * `error` says why and the target is left 'summary_failed' for Retry.
 */
export async function mergeAndSummarize(db, target, sources, { dataDir = env.dataDir, exportDir = env.exportDir } = {}) {
  const merged = db.mergeMeetings(target.id, sources.map((m) => m.id));
  let error = null;
  // Progress is registered before the first await, so the target can't be
  // deleted, retried or merged again while this runs.
  await withMeetingProgress(target.id, null, async () => {
    // The sources are gone from the db; drop their audio and transcript
    // exports (never throws), then re-summarize the combined transcript.
    await Promise.all(sources.map((m) => removeMeetingArtifacts(m, { dataDir, exportDir })));
    const meeting = db.getMeeting(target.id);
    try {
      const { notes, talktime, modelUsed } = await summarizeStored(db, meeting, getGuildConfig(db, meeting.guild_id));
      db.replaceSummary(meeting.id, meeting.guild_id, notes, talktime, modelUsed, meeting.started_at);
      db.setMeetingDone(meeting.id);
    } catch (err) {
      db.setMeetingStatus(meeting.id, 'summary_failed');
      error = err;
    }
  });
  await autoExportMeeting(db, target.id);
  return { merged, error };
}
