// Two people may use the same display name. They must stay two people in the
// transcript the summarizer reads, in talk time and in action items.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/store/db.js';
import { buildTranscript, computeTalkTime } from '../src/pipeline/summarize.js';
import { distinctNames, resolveAssignees, speakerIdentities } from '../src/store/people.js';

const said = (userId, displayName, startMs, text) => ({ userId, displayName, startMs, endMs: startMs + 1000, text });
const twoAlexes = [said('200', 'Alex', 0, 'I will ship it'), said('100', 'Alex', 1200, 'I will not'), said('300', 'Dana', 2400, 'Fine')];

test('two accounts with one name are two speakers in the transcript', () => {
  assert.equal(buildTranscript(twoAlexes), '[00:00] Alex (2): I will ship it\n[00:01] Alex (1): I will not\n[00:02] Dana: Fine');
});

test('and two rows in talk time, with their user ids', () => {
  const rows = computeTalkTime(twoAlexes).map(({ userId, displayName, ms }) => ({ userId, displayName, ms }));
  assert.deepEqual(rows, [
    { userId: '200', displayName: 'Alex (2)', ms: 1000 },
    { userId: '100', displayName: 'Alex (1)', ms: 1000 },
    { userId: '300', displayName: 'Dana', ms: 1000 },
  ]);
});

test('voices an admin gave the same name are one person', () => {
  const lines = [said('shared-7-1-1', 'Anna', 0, 'One'), said('shared-7-1-3', 'Anna', 1200, 'two'), said('400', 'Anna', 2400, 'three')];
  assert.equal(buildTranscript(lines), '[00:00] Anna: One two three');
  assert.deepEqual(computeTalkTime(lines).map(({ userId, words }) => ({ userId, words })), [{ userId: '400', words: 3 }]);
  const unknown = computeTalkTime(lines.slice(0, 2));
  assert.deepEqual(unknown.map(({ userId, displayName }) => ({ userId, displayName })), [{ userId: null, displayName: 'Anna' }]);
});

test('a voice named like two accounts is not given to either of them', () => {
  const identify = speakerIdentities([...twoAlexes, said('import-7-1', 'Alex', 0, '')]);
  assert.deepEqual(identify({ userId: 'import-7-1', displayName: 'Alex' }), { userId: null, name: 'Alex' });
});

test('an action item goes to the Alex the notes name, and to nobody when they name neither', () => {
  const attendees = [{ user_id: '200', display_name: 'Alex' }, { user_id: '100', display_name: 'Alex' }];
  assert.deepEqual(distinctNames(attendees), ['Alex (2)', 'Alex (1)']);
  assert.deepEqual(resolveAssignees('Alex (2)', attendees), [{ userId: '200', displayName: 'Alex' }]);
  assert.deepEqual(resolveAssignees('Alex', attendees), [{ userId: null, displayName: 'Alex' }]);
});

test('the talk-time board counts both people under their own account', () => {
  const db = openDb(':memory:');
  const id = db.createMeeting({ guildId: 'g', channelId: 'c', channelName: 'general', startedAt: '2026-03-01T09:00:00.000Z' });
  db.addAttendee(id, '200', 'Alex');
  db.addAttendee(id, '100', 'Alex');
  db.saveSummary(id, {}, computeTalkTime(twoAlexes.slice(0, 2)), 'test:m');
  assert.deepEqual(db.talkTimeLeaderboard('g').map((p) => p.userId).sort(), ['100', '200']);
});

test('a namesake who said nothing is counted too, so all lists use the same numbers', () => {
  const attendees = [{ user_id: '200', display_name: 'Alex' }, { user_id: '100', display_name: 'Alex' }];
  const lines = twoAlexes.slice(0, 1);
  assert.equal(buildTranscript(lines, attendees), '[00:00] Alex (2): I will ship it');
  assert.deepEqual(computeTalkTime(lines, attendees).map((row) => row.displayName), ['Alex (2)']);
});
