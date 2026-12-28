#!/usr/bin/env node
// Copy the database to one file, also while Parley is running.
//
//   node scripts/backup-db.mjs [outPath]
//
// Default out: DATA_DIR/backups/meetings-<UTC date>-<time>.db. An existing file
// is never replaced. Copying meetings.db by hand can miss the latest changes,
// because SQLite keeps them in meetings.db-wal until a checkpoint.
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../src/config/env.js';

function defaultOut() {
  const [date, time] = new Date().toISOString().replace(/[-:]|\..*$/g, '').split('T');
  return join(config.dataDir, 'backups', `meetings-${date}-${time}.db`);
}

// Not openDb(): that would upgrade the schema of the database being saved.
function copyDatabase(source, target) {
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.prepare('VACUUM INTO ?').run(target);
  } finally {
    db.close();
  }
}

function countMeetings(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const { integrity_check: result } = db.prepare('PRAGMA integrity_check').get();
    if (result !== 'ok') throw new Error(`the copy is damaged (${result})`);
    return db.prepare('SELECT COUNT(*) AS n FROM meetings').get().n;
  } finally {
    db.close();
  }
}

function backup(source, out) {
  if (!existsSync(source)) throw new Error(`No database at ${source}. Set DATA_DIR to Parley's data folder.`);
  if (existsSync(out)) throw new Error(`${out} already exists.`);
  mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
  // Under a temporary name until it is complete and checked.
  const partial = `${out}.partial`;
  rmSync(partial, { force: true });
  try {
    copyDatabase(source, partial);
    const meetings = countMeetings(partial);
    renameSync(partial, out);
    return meetings;
  } finally {
    rmSync(partial, { force: true });
  }
}

process.umask(0o077); // the copy holds transcripts and password hashes
const out = resolve(process.argv[2] || defaultOut());
try {
  const meetings = backup(join(config.dataDir, 'meetings.db'), out);
  console.log(`Saved ${meetings} meetings to ${out}`);
} catch (err) {
  console.error(`Backup failed: ${err.message}`);
  process.exitCode = 1;
}
