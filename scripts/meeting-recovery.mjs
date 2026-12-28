// What reprocess-meeting.mjs and retranscribe-meeting.mjs share: they are the
// dashboard's Retry and Regenerate for the command line, with the same checks.
import { join } from 'node:path';
import { config } from '../src/config/env.js';
import { openDb } from '../src/store/db.js';
import { retryEligible, retryMeeting, retryPlan } from '../src/pipeline/retry.js';

// The lock that stops two runs on one meeting lives inside the bot's process,
// so these scripts never touch a meeting that something may be working on.
const NOT_NOW = {
  recording: 'It is still being recorded.',
  processing: 'It is being processed. If Parley is not running, start it once: it marks interrupted meetings, and they can be retried then.',
  speaker_review: 'It waits for the names of its speakers. Open it in the dashboard and name them.',
};

export class Refusal extends Error {}

/** Why this meeting cannot be worked on now, whatever is asked for; or null. */
export const refusalFor = (meeting) => NOT_NOW[meeting.status] ?? null;

/** Retry a failed (or incomplete) meeting when that means `action`. */
export async function retryWhen(action, { db, meeting }, otherwise) {
  const plan = retryPlan(db, meeting.id, { dataDir: config.dataDir });
  if (!retryEligible(meeting, plan) || plan.action !== action) throw new Refusal(plan.ok ? otherwise : plan.reason);
  return retryMeeting(db, meeting.id, { dataDir: config.dataDir });
}

/**
 * Run `recover({ db, meeting })` for the meeting number on the command line and
 * print how it went. The exit code is 1 unless it worked.
 */
export async function runRecovery(script, recover) {
  const id = Number(process.argv[2]);
  if (!Number.isSafeInteger(id) || id < 1) {
    console.error(`Usage: node scripts/${script} <meetingId>`);
    process.exitCode = 1;
    return;
  }
  const db = openDb(join(config.dataDir, 'meetings.db'));
  try {
    const meeting = db.getMeeting(id);
    if (!meeting) throw new Refusal('It does not exist.');
    const refusal = refusalFor(meeting);
    if (refusal) throw new Refusal(refusal);
    const result = await recover({ db, meeting });
    if (!result.ok) throw new Refusal(`${result.reason} (status: ${db.getMeeting(id).status})`);
    report(id, db.getMeeting(id).status, result, db.getSummary(id)?.notes);
  } catch (err) {
    if (!(err instanceof Refusal)) throw err;
    console.error(`Meeting ${id}: ${err.message}`);
    process.exitCode = 1;
  } finally {
    db.sql.close();
  }
}

function report(id, status, { empty, exportError }, notes) {
  if (status === 'speaker_review') console.log(`Meeting ${id} is transcribed. Name its speakers in the dashboard to get the notes.`);
  else if (empty) console.log(`Meeting ${id} is transcribed, but nothing was said in it.`);
  else console.log(`Done. Meeting ${id} is ready in the dashboard and with /summary.\nTL;DR: ${notes?.tldr ?? '(none)'}`);
  if (exportError) console.warn(`The automatic export failed: ${exportError}`);
}
