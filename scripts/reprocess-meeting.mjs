// Write a meeting's notes again from its stored transcript, without the
// speech-to-text sidecar. Use it when the status is summary_failed, or to
// regenerate the notes of a finished meeting with the current settings.
//
//   node scripts/reprocess-meeting.mjs <meetingId>
//
// Nothing is posted to Discord (that needs the running bot).
import { regenerateSummary } from '../src/pipeline/retry.js';
import { retryWhen, runRecovery } from './meeting-recovery.mjs';

await runRecovery('reprocess-meeting.mjs', ({ db, meeting }) => (meeting.status === 'done'
  ? regenerateSummary(db, meeting.id)
  : retryWhen('resummarize', { db, meeting },
    `Its transcript is not complete. Use: node scripts/retranscribe-meeting.mjs ${meeting.id}`)));
