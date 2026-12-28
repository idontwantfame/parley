// Transcribe a meeting again from its saved audio (audio/<meetingId>/*.pcm) and
// write its notes. Use it when the status is transcription_failed, for example
// because the speech-to-text sidecar was down, or when some turns are missing.
//
//   node scripts/retranscribe-meeting.mjs <meetingId>
//
// The server's speech-to-text provider must be reachable (npm run sidecar).
// Nothing is posted to Discord (that needs the running bot).
import { retryWhen, runRecovery } from './meeting-recovery.mjs';

await runRecovery('retranscribe-meeting.mjs', (target) => retryWhen('retranscribe', target,
  `Its transcript is already saved. To write the notes again, use: node scripts/reprocess-meeting.mjs ${target.meeting.id}`));
