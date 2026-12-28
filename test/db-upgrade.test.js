// Opening a database file: upgrades from older versions, two processes at the
// same moment, and files written by a newer version.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/store/db.js';
import { SCHEMA_VERSION } from '../src/store/migrations.js';
import { installUsers } from '../src/store/users.js';

const DB_MODULE = new URL('../src/store/db.js', import.meta.url).href;
const USERS_MODULE = new URL('../src/store/users.js', import.meta.url).href;

// The tables of an early release, with one meeting, its notes and an account.
const EARLY_RELEASE = `
  CREATE TABLE meetings (id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT, channel_id TEXT, channel_name TEXT,
    started_at TEXT, ended_at TEXT, status TEXT NOT NULL DEFAULT 'recording');
  CREATE TABLE attendees (meeting_id INTEGER, user_id TEXT, display_name TEXT, UNIQUE(meeting_id, user_id));
  CREATE TABLE summaries (meeting_id INTEGER PRIMARY KEY, notes_json TEXT, talktime_json TEXT, model_used TEXT, created_at TEXT);
  CREATE TABLE guild_config (guild_id TEXT PRIMARY KEY, summarizer_provider TEXT, summarizer_model TEXT, whisper_model TEXT,
    notes_channel_id TEXT, use_thread INTEGER, auto_join INTEGER, language TEXT);
  CREATE TABLE todos (id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, meeting_id INTEGER, assignee TEXT,
    task TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
  CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE, email TEXT,
    password_hash TEXT NOT NULL, is_admin INTEGER NOT NULL DEFAULT 0, must_change_password INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL);
  INSERT INTO meetings VALUES (1, 'g', 'c', 'general', '2025-01-01T10:00:00.000Z', '2025-01-01T11:00:00.000Z', 'done');
  INSERT INTO attendees VALUES (1, '100', 'Alice');
  INSERT INTO summaries VALUES (1, '{"tldr":"Old notes"}', '[]', 'm', '2025-01-01T11:00:00.000Z');
  INSERT INTO todos VALUES (1, 'g', 1, 'Alice', 'ship it', 1, '2025-01-01T10:00:00.000Z');
  INSERT INTO users VALUES (1, 'admin', NULL, 'scrypt$00$00', 1, 0, '2025-01-01T10:00:00.000Z');`;

function oldFile(t, sql = EARLY_RELEASE) {
  const dir = mkdtempSync(join(tmpdir(), 'parley-upgrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'meetings.db');
  const raw = new DatabaseSync(path);
  raw.exec(sql);
  raw.close();
  return path;
}

const versionOf = (db) => db.sql.prepare('PRAGMA user_version').get().user_version;
const columnsOf = (db, table) => db.sql.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name).sort();

test('a database of an early release keeps its data and gets today\'s schema', (t) => {
  const path = oldFile(t);
  const db = openDb(path);
  const fresh = openDb(':memory:');
  installUsers(db);
  installUsers(fresh, { log: { warn() {} } });
  for (const table of ['meetings', 'guild_config', 'summaries', 'todos', 'users']) {
    assert.deepEqual(columnsOf(db, table), columnsOf(fresh, table), table);
  }
  assert.equal(versionOf(db), SCHEMA_VERSION);
  assert.equal(db.getSummary(1).notes.tldr, 'Old notes');
  assert.equal(db.getMeeting(1).transcription_complete, null, 'unknown, not "complete"');
  const [todo] = db.listTodos('g');
  assert.deepEqual([todo.done, todo.touched, todo.assignees], [1, 1, [{ userId: '100', name: 'Alice' }]]);
  db.sql.close();
});

test('many processes can open the same old database at the same moment', { timeout: 60_000 }, async (t) => {
  const path = oldFile(t);
  const script = `const { openDb } = await import(${JSON.stringify(DB_MODULE)});
    const { installUsers } = await import(${JSON.stringify(USERS_MODULE)});
    process.stdout.write('ready');
    await new Promise((resolve) => process.stdin.once('data', resolve));
    const db = openDb(${JSON.stringify(path)});
    installUsers(db);
    db.sql.close();
    process.exit(0);`;
  const children = Array.from({ length: 6 }, () => spawn(process.execPath, ['--input-type=module', '-e', script]));
  const errors = children.map((child) => { const out = []; child.stderr.on('data', (d) => out.push(d)); return out; });
  const exits = children.map((child) => once(child, 'exit'));
  await Promise.all(children.map((child) => once(child.stdout, 'data')));
  for (const child of children) child.stdin.write('go'); // all of them at once
  const codes = (await Promise.all(exits)).map(([code]) => code);
  assert.deepEqual(codes, codes.map(() => 0), errors.map((out) => Buffer.concat(out).toString()).join('\n'));
  const db = openDb(path);
  assert.equal(db.listTodos('g')[0].assignees.length, 1, 'linked once, not once per process');
  db.sql.close();
});

test('a database of a newer version is refused and not changed', (t) => {
  const path = oldFile(t, `${EARLY_RELEASE} PRAGMA user_version = ${SCHEMA_VERSION + 1};`);
  assert.throws(() => openDb(path), /newer version of Parley.*backup/s);
  const raw = new DatabaseSync(path);
  assert.equal(raw.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION + 1);
  assert.equal(raw.prepare('PRAGMA table_info(meetings)').all().length, 7);
  raw.close();
});

test('an upgrade that fails halfway leaves the file as it was', (t) => {
  // The meetings table is upgraded before the todos table, which is broken here.
  const path = oldFile(t, EARLY_RELEASE.replace("assignee TEXT,\n    task", "task").replace("1, 'Alice', 'ship it'", "1, 'ship it'"));
  assert.throws(() => openDb(path));
  const raw = new DatabaseSync(path);
  assert.equal(raw.prepare('PRAGMA table_info(meetings)').all().length, 7);
  assert.equal(raw.prepare('PRAGMA user_version').get().user_version, 0);
  raw.close();
});
