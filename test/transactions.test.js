// Changes that touch several tables happen completely or not at all: the last
// step of each one is made to fail, and the database must be as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/store/db.js';
import { installUsers } from '../src/store/users.js';

const quiet = { info() {}, warn() {}, error() {}, log() {} };
const NOTES = { title: 'T', tldr: 'x', topics: [], decisions: [], openQuestions: [], actionItems: [{ assignee: 'Alice', task: 'new task' }] };

function content({ sql }) {
  const tables = sql.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'utterances_fts%' AND name NOT LIKE 'sqlite_%'`).all();
  const rows = tables.map(({ name }) => [name, sql.prepare(`SELECT * FROM "${name}"`).all()]);
  const found = sql.prepare(`SELECT rowid FROM utterances_fts WHERE utterances_fts MATCH 'hello'`).all();
  return JSON.stringify([rows, found]);
}

// Two meetings of one campaign with a transcript, notes and action items, and a user.
function filled() {
  const db = openDb(':memory:');
  const users = installUsers(db, { log: quiet });
  const user = users.createUser({ username: 'member', password: 'password-1' });
  users.createSession(user.id);
  const campaign = Number(db.createCampaign({ guildId: 'g', name: 'C' }));
  db.linkCampaignChannel(campaign, { guildId: 'g', channelId: 'c' });
  const [a, b] = [1, 2].map(() => {
    const id = Number(db.createMeeting({ guildId: 'g', channelId: 'c', channelName: 'x', startedAt: '2026-03-04T05:06:07Z' }));
    db.addAttendee(id, 'u1', 'Alice');
    db.addUtterance({ meetingId: id, userId: 'u1', displayName: 'Alice', startMs: id, endMs: id + 1, text: 'hello' });
    db.replaceSummary(id, 'g', { ...NOTES, actionItems: [{ assignee: 'Alice', task: `task ${id}` }] }, [], 'm', '2026-03-04T06:00:00Z');
    db.setMeetingStatus(id, 'done');
    return id;
  });
  return { db, users, user, campaign, a, b, todos: db.listTodos('g').map((t) => t.id) };
}

const CHANGES = {
  deleteMeeting: ['DELETE ON meetings', ({ db, a }) => db.deleteMeeting(a)],
  mergeMeetings: ['DELETE ON meetings', ({ db, a, b }) => db.mergeMeetings(a, [b])],
  replaceUtterances: ['UPDATE ON meetings', ({ db, a }) => db.replaceUtterances(a, [], { complete: true })],
  approveSpeakerReview: ['UPDATE ON attendees', ({ db, a }) => db.approveSpeakerReview(a, [['u1', 'Bob']]), ({ db, a }) => db.setMeetingStatus(a, 'speaker_review')],
  deleteCampaign: ['DELETE ON campaigns', ({ db, campaign }) => db.deleteCampaign(campaign)],
  linkCampaignChannel: ['UPDATE ON meetings', ({ db, campaign }) => db.linkCampaignChannel(campaign, { guildId: 'g', channelId: 'c2', includePast: true }),
    ({ db }) => db.createMeeting({ guildId: 'g', channelId: 'c2', channelName: 'y', startedAt: '2026-03-04T05:06:07Z' })],
  replaceSummary: ['INSERT ON todo_assignees', ({ db, a }) => db.replaceSummary(a, 'g', NOTES, [], 'm2', '2026-03-05T06:00:00Z')],
  replaceAutoTodos: ['INSERT ON todo_assignees', ({ db, a }) => db.replaceAutoTodos(a, 'g', NOTES.actionItems)],
  seedTodos: ['INSERT ON todo_assignees', ({ db, a }) => db.seedTodos(a, 'g', NOTES.actionItems)],
  updateTodo: ['DELETE ON todo_assignees', ({ db, todos }) => db.updateTodo(todos[0], { task: 'other', assignees: [{ userId: 'u1' }] })],
  mergeTodos: ['DELETE ON todo_assignees', ({ db, todos }) => db.mergeTodos(todos)],
  deleteUser: ['DELETE ON users', ({ users, user }) => users.deleteUser(user.id)],
};

for (const [name, [lastStep, change, prepare = () => {}]] of Object.entries(CHANGES)) {
  test(`${name} leaves nothing half done when its last step fails`, () => {
    const ctx = filled();
    prepare(ctx);
    const before = content(ctx.db);
    ctx.db.sql.exec(`CREATE TEMP TRIGGER broken BEFORE ${lastStep} BEGIN SELECT RAISE(ABORT, 'disk trouble'); END`);
    assert.throws(() => change(ctx), /disk trouble/);
    assert.equal(content(ctx.db), before);
    ctx.db.sql.exec('DROP TRIGGER broken');
    change(ctx); // and the connection is usable again
    assert.notEqual(content(ctx.db), before);
  });
}

test('hashing the session keys of an old version happens for all sessions or none', () => {
  const db = openDb(':memory:');
  installUsers(db, { log: quiet });
  const add = db.sql.prepare(`INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, 1, '2026-01-01', '2999-01-01')`);
  for (const token of ['first', 'second']) add.run(token);
  db.sql.exec(`CREATE TEMP TRIGGER broken BEFORE UPDATE ON sessions WHEN OLD.token = 'second' BEGIN SELECT RAISE(ABORT, 'disk trouble'); END`);
  assert.throws(() => installUsers(db, { log: quiet }), /disk trouble/);
  const tokens = () => db.sql.prepare('SELECT token FROM sessions ORDER BY rowid').all().map((row) => row.token);
  assert.deepEqual(tokens(), ['first', 'second']);
  db.sql.exec('DROP TRIGGER broken');
  installUsers(db, { log: quiet });
  assert.equal(tokens().some((token) => ['first', 'second'].includes(token)), false);
});
