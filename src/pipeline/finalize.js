// What happens to a recording once capture has stopped: run the pipeline, then
// settle its audio, its row and the notice in Discord. The Discord side is
// injected (`post` the notes, `notify` a channel), so this runs without a bot.
import { rm } from 'node:fs/promises';
import { getGuildConfig } from '../store/config.js';
import { canDiscardAudio } from '../voice/recording-archive.js';
import { speakerReviewNotice } from '../delivery/post.js';
import { processMeeting } from './orchestrator.js';

export function createFinalizer({ db, post, notify, pipeline = {} }) {
  return async function finalizeMeeting(meetingId, tracks, session) {
    const meeting = db.getMeeting(meetingId);
    const cfg = getGuildConfig(db, meeting.guild_id);
    try {
      const result = await processMeeting(db, meetingId, {
        tracks,
        cfg,
        // The row as it is by then: it says what is missing from the transcript.
        deliver: async (notes, talktime) => post({ meeting: db.getMeeting(meetingId), cfg, notes, talktime }),
        ...pipeline, // tests: transcribe, summarizer
      });
      // Keep the PCM whenever a retry could still need it (partial transcript).
      if (canDiscardAudio(result, db.getMeeting(meetingId))) {
        await rm(session.audioDir, { recursive: true, force: true }).catch(() => {});
      }
      // Nobody spoke — drop the empty meeting record entirely.
      if (result?.empty) db.deleteMeeting(meetingId);
      else if (result?.reviewPending) await notify(cfg.notesChannelId || meeting.channel_id, speakerReviewNotice(meetingId));
      // Summary succeeded but posting didn't (perms/deleted channel): the notes
      // are safe in the dashboard and the meeting stays 'done'. Best-effort ping
      // the origin channel so people aren't left waiting on a thread that never comes.
      else if (result?.deliveryError) {
        await notify(meeting.channel_id, `⚠️ Meeting ${meetingId} notes are ready in the dashboard, but I couldn't post them here: ${result.deliveryError}`);
      }
    } catch (err) {
      console.error(`Meeting ${meetingId} failed:`, err.message);
      const reason = err.userMessage || err.message;
      await notify(cfg.notesChannelId || meeting.channel_id, `⚠️ Meeting ${meetingId} failed: ${reason}\nOpen the meeting in Parley to see the available recovery options.`);
    }
  };
}
