// Parley-specific behaviour of editable action items, on top of the upstream
// cases in todos-editable.test.js: speaker renames, imported and shared-mic
// voices, the meeting page's list and the edit input checks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/store/db.js';
import { todoPatchOf, TODO_MERGE_MAX } from '../src/web/api-input.js';

function seed() {
  const db = openDb(':memory:');
  const m = db.createMeeting({ guildId: 'g', channelId: 'c', channelName: 'general', startedAt: '2026-06-01T10:00:00Z' });
  db.addAttendee(m, 'u1', 'Dana Reyes');
  db.addAttendee(m, 'u2', 'Omar');
  return { db, m };
}

test('listPeople lists Discord members under their rename and leaves out per-meeting voices', () => {
  const { db, m } = seed();
  db.addAttendee(m, `import-${m}-1`, 'Speaker 1');
  db.addAttendee(m, `shared-${m}-u2-1`, 'Voice 1');
  db.setSpeakerName('g', 'u2', 'Omar K');
  assert.deepEqual(db.listPeople('g'), [{ userId: 'u1', name: 'Dana Reyes' }, { userId: 'u2', name: 'Omar K' }]);
});

test('an assignee linked to an imported voice shows that voice\'s current name', () => {
  const { db, m } = seed();
  db.addAttendee(m, `import-${m}-1`, 'Speaker 1');
  db.seedTodos(m, 'g', [{ assignee: 'Speaker 1', task: 'send the deck' }]);
  db.setSpeakerName('g', `import-${m}-1`, 'Priya');
  const [todo] = db.listTodos('g');
  assert.deepEqual(todo.assignees, [{ userId: `import-${m}-1`, name: 'Priya' }]);
});

test('listMeetingTodos returns the live items of one meeting with assignees', () => {
  const { db, m } = seed();
  db.seedTodos(m, 'g', [{ assignee: 'Dana', task: 'one' }, { assignee: 'Omar', task: 'two' }]);
  db.deleteTodo(db.listTodos('g').find((t) => t.task === 'two').id);
  assert.deepEqual(db.listMeetingTodos(m).map((t) => [t.task, t.assignees.map((a) => a.userId)]), [['one', ['u1']]]);
  assert.deepEqual(db.listMeetingTodos(9999), []);
});

test('replaceSummary keeps edited items inside its single transaction', () => {
  const { db, m } = seed();
  db.seedTodos(m, 'g', [{ assignee: 'Dana', task: 'draft' }, { assignee: 'Omar', task: 'auto' }]);
  db.updateTodo(db.listTodos('g').find((t) => t.task === 'draft').id, { task: 'draft, reworded' });
  const notes = { tldr: 'x', actionItems: [{ assignee: 'Dana', task: 'draft' }, { assignee: 'Omar', task: 'fresh' }] };
  assert.equal(db.replaceSummary(m, 'g', notes, [], 'test:m', '2026-06-01T10:00:00Z'), 1);
  assert.deepEqual(db.listTodos('g').map((t) => t.task).sort(), ['draft, reworded', 'fresh']);
  assert.equal(db.getSummary(m).notes.tldr, 'x');
});

test('the talk-time leaderboard still groups an imported voice by name', () => {
  const db = openDb(':memory:');
  for (const day of ['2026-06-01', '2026-06-02']) {
    const m = db.createMeeting({ guildId: 'g', channelId: null, channelName: 'Import', startedAt: `${day}T10:00:00Z` });
    db.addAttendee(m, `import-${m}-1`, 'Priya');
    db.saveSummary(m, {}, [{ displayName: 'Priya', ms: 1000, words: 5 }], 'test:m');
  }
  assert.deepEqual(db.talkTimeLeaderboard('g'), [{ userId: null, displayName: 'Priya', ms: 2000, words: 10, meetings: 2 }]);
});

test('todoPatchOf accepts done, task and assignees and rejects anything else', () => {
  assert.deepEqual(todoPatchOf({ done: true, task: 'x', assignees: [{ userId: 'u1' }, { name: 'Marcus' }] }),
    { patch: { done: true, task: 'x', assignees: [{ userId: 'u1' }, { name: 'Marcus' }] } });
  assert.deepEqual(todoPatchOf({ assignees: [] }), { patch: { assignees: [] } });
  for (const body of [
    null, [], {}, { done: 'yes' }, { task: 5 }, { task: 'x'.repeat(1001) },
    { assignees: 'Bob' }, { assignees: ['Bob'] }, { assignees: [{ userId: 7 }] }, { assignees: [{ userId: '' }] },
    { assignees: [{ name: 'x'.repeat(101) }] }, { assignees: Array.from({ length: 21 }, () => ({ name: 'a' })) },
  ]) assert.ok(todoPatchOf(body).error, JSON.stringify(body));
  assert.equal(TODO_MERGE_MAX, 100);
});

test('an edit that matches a deleted item replaces it; a live match is still refused', () => {
  const { db, m } = seed();
  db.seedTodos(m, 'g', [{ assignee: 'Bob', task: 'send report' }, { assignee: 'Bob', task: 'draft' }, { assignee: 'Bob', task: 'other' }]);
  const byTask = (task) => db.listTodos('g', { includeDeleted: true }).find((t) => t.task === task);
  db.deleteTodo(byTask('send report').id);
  const edited = db.updateTodo(byTask('draft').id, { task: 'send report' });
  assert.equal(edited.task, 'send report');
  assert.deepEqual(db.listTodos('g', { includeDeleted: true }).map((t) => t.task).sort(), ['other', 'send report']);
  assert.throws(() => db.updateTodo(byTask('other').id, { task: 'send report' }), { code: 'DUPLICATE' });
});

test('updateTodo stores each assignee once and keeps the given name for an unknown id', () => {
  const { db, m } = seed();
  db.seedTodos(m, 'g', [{ assignee: 'Dana', task: 'ship' }]);
  const id = db.listTodos('g')[0].id;
  const out = db.updateTodo(id, { assignees: [{ userId: 'u1' }, { userId: 'u1' }, { name: 'Marcus' }, { name: 'marcus' }] });
  assert.deepEqual(out.assignees, [{ userId: 'u1', name: 'Dana Reyes' }, { userId: null, name: 'Marcus' }]);
  const voice = db.updateTodo(id, { assignees: [{ userId: `import-${m}-1`, name: 'Speaker 1' }] });
  assert.deepEqual(voice.assignees, [{ userId: `import-${m}-1`, name: 'Speaker 1' }]);
  assert.deepEqual(todoPatchOf({ assignees: [{ userId: 'x', name: 'Speaker 1' }] }), { patch: { assignees: [{ userId: 'x', name: 'Speaker 1' }] } });
});
