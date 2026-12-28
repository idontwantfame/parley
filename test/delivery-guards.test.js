// Posting notes to Discord: never twice at once, and never "sending" for ever.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/store/db.js';
import { deliverSavedNotes } from '../src/delivery/status.js';
import { withMeetingProgress } from '../src/pipeline/progress.js';
import { reconcileOnBoot } from '../src/store/reconcile.js';
import { pruneMeetings } from '../src/store/meeting-retention.js';

const OLD = '2025-01-01T00:00:00.000Z';

function finished(db) {
  const id = Number(db.createMeeting({ guildId: 'g', channelId: 'c', channelName: 'x', startedAt: OLD }));
  db.saveSummary(id, { tldr: 'x', actionItems: [] }, [], 'm');
  db.setMeetingStatus(id, 'done', OLD);
  return id;
}

test('two posts of the same notes at once: the second is refused', async () => {
  const db = openDb(':memory:');
  const id = finished(db);
  const sent = [];
  let arrive;
  const first = deliverSavedNotes(db, id, () => new Promise((resolve) => { sent.push(1); arrive = resolve; }));
  assert.deepEqual(await deliverSavedNotes(db, id, async () => { sent.push(2); }), { conflict: true });
  arrive();
  assert.equal((await first).delivered, true);
  assert.deepEqual(sent, [1]);
  assert.equal((await deliverSavedNotes(db, id, async () => { sent.push(3); })).delivered, true, 'posting again later is allowed');
});

test('a post that a restart interrupted is shown as unknown and can be repeated', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'parley-delivery-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const db = openDb(':memory:');
  const [interrupted, posted] = [finished(db), finished(db)];
  db.beginDelivery(interrupted, 'now');
  db.beginDelivery(posted, 'now');
  db.finishDelivery(posted, 'posted');
  await reconcileOnBoot(db, dataDir);
  assert.equal(db.getMeeting(interrupted).delivery_status, 'unknown');
  assert.match(db.getMeeting(interrupted).delivery_error, /Check Discord/);
  assert.equal(db.getMeeting(posted).delivery_status, 'posted');
  assert.equal((await deliverSavedNotes(db, interrupted, async () => {})).delivered, true);
});

test('removing old meetings spares those that are being processed or posted', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'parley-prune-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const db = openDb(':memory:');
  const [old, processed, posting] = [finished(db), finished(db), finished(db)];
  db.beginDelivery(posting, 'now');
  await withMeetingProgress(processed, null, async () => {
    const result = await pruneMeetings(db, 30, { dryRun: false, dataDir, exportDir: join(dataDir, 'exports') });
    assert.equal(result.deleted, 1);
  });
  assert.deepEqual([old, processed, posting].map((id) => Boolean(db.getMeeting(id))), [false, true, true]);
});
