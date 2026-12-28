// scripts/backup-db.mjs: a consistent copy of a database that is in use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/store/db.js';

const SCRIPT = fileURLToPath(new URL('../scripts/backup-db.mjs', import.meta.url));

function inTempDir(work) {
  const dir = mkdtempSync(join(tmpdir(), "parley-backup's-")); // a quote in the path must not break the SQL
  const env = { ...process.env, DATA_DIR: dir, PARLEY_ENV_FILE: join(dir, '.env') };
  const backup = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: dir, env, encoding: 'utf8' });
  try { return work({ dir, backup, path: join(dir, 'meetings.db') }); } finally { rmSync(dir, { recursive: true, force: true }); }
}

function addMeetings(db, count) {
  for (let i = 0; i < count; i++) db.createMeeting({ guildId: 'g1', channelId: 'c1', channelName: 'standup', startedAt: '2026-01-01T10:00:00.000Z' });
}

function readCopy(path) {
  const sql = new DatabaseSync(path, { readOnly: true });
  try {
    return { meetings: sql.prepare('SELECT COUNT(*) AS n FROM meetings').get().n,
      check: sql.prepare('PRAGMA integrity_check').get().integrity_check };
  } finally { sql.close(); }
}

test('a backup taken during a write holds every committed row, unlike a copy of the file', () => inTempDir(({ dir, backup, path }) => {
  const db = openDb(path);
  try {
    addMeetings(db, 1);
    db.sql.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    addMeetings(db, 4); // committed, but still only in the write-ahead log
    db.sql.exec('BEGIN IMMEDIATE');
    addMeetings(db, 1); // not committed: must not be in the backup

    copyFileSync(path, join(dir, 'plain-copy.db'));
    const run = backup();

    assert.equal(run.status, 0, run.stderr);
    const [name, ...others] = readdirSync(join(dir, 'backups'));
    assert.deepEqual(others, []);
    assert.match(name, /^meetings-\d{8}-\d{6}\.db$/);
    assert.ok(run.stdout.includes(join(dir, 'backups', name)));
    assert.deepEqual(readCopy(join(dir, 'backups', name)), { meetings: 5, check: 'ok' });
    assert.equal(readCopy(join(dir, 'plain-copy.db')).meetings, 1);
    assert.equal(statSync(join(dir, 'backups', name)).mode & 0o077, 0, 'only the owner may read it');
    db.sql.exec('COMMIT');
    assert.equal(db.sql.prepare('SELECT COUNT(*) AS n FROM meetings').get().n, 6);
  } finally { db.sql.close(); }
}));

test('a restored backup opens as a normal Parley database', () => inTempDir(({ dir, backup, path }) => {
  const db = openDb(path);
  addMeetings(db, 2);
  db.sql.close();
  assert.equal(backup(join(dir, 'copy.db')).status, 0);

  const restored = openDb(join(dir, 'copy.db'));
  try {
    addMeetings(restored, 1);
    assert.equal(restored.sql.prepare('SELECT COUNT(*) AS n FROM meetings').get().n, 3);
    assert.equal(restored.sql.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  } finally { restored.sql.close(); }
}));

test('the backup does not change the schema of the original', () => inTempDir(({ dir, backup, path }) => {
  const old = new DatabaseSync(path); // an older version's database, before an upgrade
  old.exec('CREATE TABLE meetings (id INTEGER PRIMARY KEY); INSERT INTO meetings DEFAULT VALUES;');
  old.close();
  assert.equal(backup(join(dir, 'copy.db')).status, 0);
  const sql = new DatabaseSync(path, { readOnly: true });
  try { assert.equal(sql.prepare('PRAGMA table_info(meetings)').all().length, 1); } finally { sql.close(); }
}));

test('the backup never overwrites a file and never creates an empty database', () => inTempDir(({ dir, backup, path }) => {
  const missing = backup();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /No database/);
  assert.deepEqual(readdirSync(dir), []);

  openDb(path).sql.close();
  writeFileSync(join(dir, 'taken.db'), 'earlier backup');
  const taken = backup(join(dir, 'taken.db'));
  assert.equal(taken.status, 1);
  assert.match(taken.stderr, /already exists/);
  assert.equal(statSync(join(dir, 'taken.db')).size, 'earlier backup'.length);
}));
