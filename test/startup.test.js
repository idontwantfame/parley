// Starting Parley: damaged rows, a taken port and the health check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/store/db.js';
import { resolveWebPort } from '../src/config/env.js';
import { createWebServer, startWebServer } from '../src/web/server.js';

const INDEX = fileURLToPath(new URL('../src/index.js', import.meta.url));

function captureWarnings(t) {
  const lines = [];
  t.mock.method(console, 'warn', (...args) => { lines.push(args.join(' ')); });
  return lines;
}

function meeting(db, task) {
  const id = db.createMeeting({ guildId: 'g', channelId: 'c', channelName: 'general', startedAt: '2026-03-01T09:00:00.000Z' });
  db.saveSummary(id, { title: 'Plan', actionItems: [{ task }] }, [], 'test:m', '2026-03-05T09:00:00.000Z');
  return id;
}

test('a damaged summary row is skipped and named in the log; the dashboard still starts', async (t) => {
  const db = openDb(':memory:');
  const [damaged, healthy] = [meeting(db, 'lost'), meeting(db, 'kept')];
  db.sql.prepare('UPDATE summaries SET notes_json = substr(notes_json, 1, 10) WHERE meeting_id = ?').run(damaged);
  db.sql.prepare(`UPDATE summaries SET talktime_json = '[{' WHERE meeting_id = ?`).run(healthy);
  db.seedTodos(damaged, 'g', [{ task: 'written before' }], '2026-03-01T09:00:00.000Z');
  const warnings = captureWarnings(t);
  const server = await startWebServer({ db, port: 0 });
  t.after(() => server.close());
  assert.ok(warnings.some((line) => line.includes(`meeting ${damaged}`)), warnings.join('\n'));
  assert.deepEqual(db.listTodos('g').map((todo) => todo.task), ['kept', 'written before']);
  assert.equal(db.getSummary(damaged), null, 'like a meeting without notes, so they can be written again');
  assert.deepEqual(db.getSummary(healthy).talktime, []);
  assert.equal(db.getSummary(healthy).notes.title, 'Plan');
});

test('the health check needs no sign-in and reports a broken database', async (t) => {
  const db = openDb(':memory:');
  const server = await startWebServer({ db, port: 0 });
  t.after(() => server.close());
  t.mock.method(console, 'error', () => {});
  const check = async () => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/healthz`);
    return { status: res.status, body: await res.json(), cached: res.headers.get('cache-control') };
  };
  assert.deepEqual(await check(), { status: 200, body: { status: 'ok' }, cached: 'no-store' });
  db.sql.close();
  assert.deepEqual(await check(), { status: 503, body: { status: 'unhealthy' }, cached: 'no-store' });
});

test('a port that was chosen is the only one tried; a wrong value is refused', () => {
  assert.deepEqual(resolveWebPort({}), { port: 3000, maxAttempts: undefined });
  assert.deepEqual(resolveWebPort({ WEB_UI_PORT: ' ' }), { port: 3000, maxAttempts: undefined });
  assert.deepEqual(resolveWebPort({ WEB_UI_PORT: '8080' }), { port: 8080, maxAttempts: 1 });
  for (const wrong of ['web', '80a', '0', '70000', '-1']) {
    assert.throws(() => resolveWebPort({ WEB_UI_PORT: wrong }), new RegExp(`WEB_UI_PORT is "${wrong}"`));
  }
});

// Run the real entry point without Discord credentials and without a sidecar.
function startParley(t, environment) {
  const dir = mkdtempSync(join(tmpdir(), 'parley-start-'));
  const { DISCORD_TOKEN: _token, DISCORD_CLIENT_ID: _id, ...rest } = process.env;
  const child = spawn(process.execPath, [INDEX], {
    cwd: dir, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...rest, DATA_DIR: dir, PARLEY_ENV_FILE: join(dir, '.env'), STT_URL: 'http://sidecar.invalid:8000', ...environment },
  });
  let output = '';
  const waiting = new Set();
  const read = (chunk) => { output += chunk; for (const look of waiting) look(); };
  child.stdout.on('data', read);
  child.stderr.on('data', read);
  const exited = once(child, 'exit').then(([code]) => code);
  t.after(async () => { child.kill('SIGKILL'); await exited; rmSync(dir, { recursive: true, force: true }); });
  const printed = (pattern) => new Promise((resolve, reject) => {
    const look = () => { const hit = pattern.exec(output); if (hit) { waiting.delete(look); resolve(hit); } };
    waiting.add(look);
    exited.then((code) => reject(new Error(`exited with ${code}:\n${output}`)));
    look();
  });
  return { child, exited, printed, output: () => output };
}

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { port: server.address().port, release: () => new Promise((resolve) => server.close(resolve)) };
}

test('Parley starts with an empty data folder, answers the health check and stops on SIGTERM', { timeout: 60_000 }, async (t) => {
  const { port, release } = await freePort();
  await release();
  const parley = startParley(t, { WEB_UI_PORT: String(port) });
  await parley.printed(new RegExp(`dashboard on http://127\\.0\\.0\\.1:${port}`));
  assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
  parley.child.kill('SIGTERM');
  assert.equal(await parley.exited, 0, parley.output());
});

test('Parley stops with the reason when the chosen port is taken', { timeout: 60_000 }, async (t) => {
  const { port, release } = await freePort();
  t.after(release);
  const parley = startParley(t, { WEB_UI_PORT: String(port) });
  assert.equal(await parley.exited, 1);
  assert.match(parley.output(), new RegExp(`failed to bind 127\\.0\\.0\\.1:${port}`));
});

test('the health check reports a data folder that cannot be written', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'parley-health-'));
  const server = createWebServer({ db: openDb(':memory:'), dataDir }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  t.mock.method(console, 'error', () => {});
  const status = async () => (await fetch(`http://127.0.0.1:${server.address().port}/healthz`)).status;
  assert.equal(await status(), 200);
  rmSync(dataDir, { recursive: true });
  assert.equal(await status(), 503);
});
