// scripts/seed-demo-db.mjs deletes its target first, so it must not do that to
// an existing file (a real database, given by mistake) unless told to.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../scripts/seed-demo-db.mjs', import.meta.url));

function inTempDir(work) {
  const dir = mkdtempSync(join(tmpdir(), 'parley-seed-'));
  const seed = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: dir, encoding: 'utf8' });
  try { return work({ dir, seed }); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('the demo script leaves an existing file alone', () => inTempDir(({ dir, seed }) => {
  for (const name of ['meetings.db', 'other.db-wal']) writeFileSync(join(dir, name), 'real data');

  const direct = seed(join(dir, 'meetings.db'));
  const leftoverLog = seed(join(dir, 'other.db'));

  assert.equal(direct.status, 1);
  assert.match(direct.stderr, /already exists.*--force/s);
  assert.equal(leftoverLog.status, 1);
  assert.equal(readFileSync(join(dir, 'meetings.db'), 'utf8'), 'real data');
  assert.equal(readFileSync(join(dir, 'other.db-wal'), 'utf8'), 'real data');
}));

test('the demo script creates a new file, and replaces one with --force', () => inTempDir(({ dir, seed }) => {
  const created = seed();
  const refused = seed();
  const replaced = seed('--force');

  assert.equal(created.status, 0, created.stderr);
  assert.equal(refused.status, 1);
  assert.equal(replaced.status, 0, replaced.stderr);
  assert.match(replaced.stdout, /Seeded \d+ meetings into .*demo/);
  assert.equal(readFileSync(join(dir, 'demo', 'meetings.db')).subarray(0, 15).toString(), 'SQLite format 3');
}));
