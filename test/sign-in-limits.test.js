// What a sign-in may outlive (nothing: not a password reset, not a change of
// the SSO rules) and how many attempts one client gets.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import express from 'express';
import { authRouter } from '../src/web/auth.js';
import { openDb } from '../src/store/db.js';
import { installUsers } from '../src/store/users.js';
import { createWebServer } from '../src/web/server.js';
import { createOidcService } from '../src/web/oidc-service.js';
import { resolveAuthSettings } from '../src/config/auth-settings.js';
import { createCheckGate } from '../src/web/sign-in-limits.js';

const quiet = { info() {}, warn() {}, error() {}, log() {} };
const OLD = 'old-password-1';
const NEW = 'new-password-1';

async function setup(t, authEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'parley-sign-in-'));
  const db = openDb(':memory:');
  const users = installUsers(db, { firstRunPassword: 'first-run', log: quiet });
  const admin = users.getUserByUsername('admin');
  users.setPassword(admin.id, OLD);
  const env = { auth: resolveAuthSettings(authEnv) };
  const oidc = createOidcService({ env, envPath: join(dir, '.env'), log: quiet });
  const server = createWebServer({ db, users, oidc }).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });
  const send = (method, path, body, cookie) => fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
    method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body),
  });
  const login = (username, password) => send('POST', '/auth/login', { username, password });
  const cookieOf = (user) => `parley_session=${users.createSession(user.id).token}`;
  const sessions = (userId) => db.sql.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?').get(userId).n;
  return { db, users, admin, send, login, cookieOf, sessions };
}

// Let the password check start with the old hash, then change the password
// before its result is used.
function resetDuringCheck(users, reset) {
  const authenticate = users.authenticate.bind(users);
  users.authenticate = (...args) => {
    const pending = authenticate(...args); // has read the old hash by now
    reset();
    return pending;
  };
}

test('a sign-in that started before a password reset does not survive it', async (t) => {
  const { users, admin, login, sessions } = await setup(t);
  resetDuringCheck(users, () => { users.setPassword(admin.id, NEW); users.deleteUserSessions(admin.id); });
  const res = await login('admin', OLD);
  assert.equal(res.status, 401);
  assert.equal(res.headers.get('set-cookie'), null);
  assert.equal(sessions(admin.id), 0);
});

test('a password change that started before an admin reset cannot undo the reset', async (t) => {
  const { users, admin, send, cookieOf } = await setup(t);
  const cookie = cookieOf(admin);
  const check = users.authenticate.bind(users);
  resetDuringCheck(users, () => { users.setPassword(admin.id, NEW); users.deleteUserSessions(admin.id); });
  const res = await send('POST', '/auth/password', { currentPassword: OLD, newPassword: 'attacker-choice' }, cookie);
  assert.equal(res.status, 400);
  assert.equal(await check('admin', 'attacker-choice'), null);
  assert.ok(await check('admin', NEW), 'the password the admin set still applies');
});

test('one client gets a limited number of failures, whatever names it tries', async (t) => {
  const { login } = await setup(t);
  const statuses = [];
  for (let i = 0; i < 31; i++) statuses.push((await login(`user${i}`, 'wrong')).status);
  assert.deepEqual([...new Set(statuses.slice(0, 30))], [401]);
  assert.equal(statuses[30], 429);
  assert.equal((await login('admin', OLD)).status, 429, 'also for a correct password, until the time is over');
});

test('successful sign-ins do not use up the limit of a client', async (t) => {
  const { login } = await setup(t);
  for (let i = 0; i < 35; i++) assert.equal((await login('admin', OLD)).status, 200);
});

test('at most two password checks run at once, a few wait and the rest are refused', async () => {
  let running = 0;
  let peak = 0;
  const gate = createCheckGate();
  const check = async () => {
    running += 1;
    peak = Math.max(peak, running);
    await new Promise((resolve) => setImmediate(resolve));
    running -= 1;
    return 'checked';
  };
  const results = await Promise.all(Array.from({ length: 100 }, () => (gate.isFull() ? null : gate.run(check))));
  assert.equal(peak, 2);
  assert.equal(results.filter((r) => r === 'checked').length, 22);
  assert.equal(results.filter((r) => r === null).length, 78);
  assert.equal(await gate.run(check), 'checked', 'the gate opens again');
  await assert.rejects(gate.run(async () => { throw new Error('x'); }), /x/);
  assert.equal(await gate.run(check), 'checked', 'a failed check frees its place');
});

// ── single sign-on ────────────────────────────────────────────────────────────
const SSO = { OIDC_ENABLED: 'true', OIDC_ISSUER: 'http://127.0.0.1:9/', OIDC_CLIENT_ID: 'c', OIDC_CLIENT_SECRET: 's',
  PUBLIC_URL: 'http://localhost', OIDC_ALLOWED_GROUPS: 'staff' };

test('narrowing who may sign in ends existing SSO sessions, except the acting admin\'s', async (t) => {
  const { users, admin, send, cookieOf, sessions } = await setup(t, SSO);
  users.linkOidc(admin.id, 'i', 'admin');
  const member = users.createSsoUser({ username: 'jo', email: null, issuer: 'i', subject: 'jo', isAdmin: false });
  const local = users.createUser({ username: 'sam', password: 'password-1' });
  const [mine] = [admin, member, local].map(cookieOf);
  const label = await send('PUT', '/system/auth', { label: 'Log in' }, mine);
  assert.equal(label.status, 200);
  assert.equal(sessions(member.id), 1, 'a new button text changes nothing about access');
  assert.equal((await send('PUT', '/system/auth', { allowedGroups: ['board'] }, mine)).status, 200);
  assert.deepEqual([admin, member, local].map((u) => sessions(u.id)), [1, 0, 1]);
});

test('an SSO session lasts a day, a password session 30 days', async (t) => {
  const { users, admin } = await setup(t);
  const days = (session) => (Date.parse(session.expiresAt) - Date.now()) / 86_400_000;
  assert.ok(Math.abs(days(users.createSession(admin.id)) - 30) < 0.01);
  assert.ok(Math.abs(days(users.createSsoSession(admin.id)) - 1) < 0.01);
});

// ── recovery with PASSWORD_LOGIN=true ─────────────────────────────────────────
// Load src/config/env.js in its own process, with the dashboard's saved file.
function loadSettings(t, { environment = {}, saved = '' }) {
  const dir = mkdtempSync(join(tmpdir(), 'parley-env-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, '.env'), saved);
  const script = `import { config } from ${JSON.stringify(new URL('../src/config/env.js', import.meta.url).href)};
    console.log(JSON.stringify({ passwordLogin: config.auth.passwordLogin, forced: config.passwordLoginForced }));`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8', env: { ...process.env, DATA_DIR: dir, PARLEY_ENV_FILE: join(dir, '.env'), ...environment },
  });
  return { status: run.status, stderr: run.stderr, settings: run.status === 0 ? JSON.parse(run.stdout.trim().split('\n').at(-1)) : null };
}

test('PASSWORD_LOGIN=true in the environment wins over the file the dashboard saved', (t) => {
  const { settings } = loadSettings(t, { environment: { PASSWORD_LOGIN: 'true' }, saved: 'PASSWORD_LOGIN=false\n' });
  assert.deepEqual(settings, { passwordLogin: true, forced: true });
});

test('without that switch the saved setting applies', (t) => {
  for (const environment of [{}, { PASSWORD_LOGIN: '' }, { PASSWORD_LOGIN: 'false' }]) {
    assert.deepEqual(loadSettings(t, { environment, saved: 'PASSWORD_LOGIN=false\n' }).settings, { passwordLogin: false, forced: false });
  }
});

test('while the environment forces password sign-in on, the dashboard says so instead of pretending to turn it off', async (t) => {
  const { users, admin, send, cookieOf } = await setup(t, SSO);
  const { config } = await import('../src/config/env.js');
  config.passwordLoginForced = true;
  t.after(() => { config.passwordLoginForced = false; });
  users.linkOidc(admin.id, 'i', 'admin');
  const res = await send('PUT', '/system/auth', { passwordLogin: false }, cookieOf(admin));
  assert.equal(res.status, 409);
  assert.match((await res.json()).error, /PASSWORD_LOGIN=true/);
});

test('a retention time that is not a number stops the start with a clear message', (t) => {
  for (const name of ['AUDIO_RETENTION_DAYS', 'MEETING_RETENTION_DAYS', 'FAILED_AUDIO_RETENTION_DAYS']) {
    const { status, stderr } = loadSettings(t, { environment: { [name]: '90d' } });
    assert.notEqual(status, 0, name);
    assert.match(stderr, new RegExp(`${name}.*"90d".*whole number of days`), name);
    for (const value of ['', ' ', '0', '90']) assert.equal(loadSettings(t, { environment: { [name]: value } }).status, 0, `${name}=${value}`);
  }
});

test('failures spread over a day never add up to a block for everyone at an address', async (t) => {
  let time = Date.now();
  const users = installUsers(openDb(':memory:'), { firstRunPassword: OLD, log: quiet });
  const server = express().use(express.json(), authRouter({ users, now: () => time })).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => server.close());
  const login = async (username, password) => (await fetch(`http://127.0.0.1:${server.address().port}/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password }),
  })).status;
  for (let i = 0; i < 31; i++) {
    assert.equal(await login(`user${i}`, 'wrong'), 401);
    time += 14 * 60_000;
  }
  for (let i = 0; i < 30; i++) await login(`other${i}`, 'wrong');
  assert.equal(await login('admin', OLD), 429);
  time += 15 * 60_000;
  assert.equal(await login('admin', OLD), 200, 'the block ends with its 15 minutes');
});

test('SSO sessions end at a start with other sign-in rules, and those of an older version within a day', async (t) => {
  const db = openDb(':memory:');
  const users = installUsers(db, { firstRunPassword: OLD, log: quiet });
  const member = users.createSsoUser({ username: 'jo', email: null, issuer: 'i', subject: 'jo', isAdmin: false });
  const local = users.createUser({ username: 'sam', password: 'password-1' });
  const start = (authEnv) => createWebServer({ db, users, oidc: createOidcService({ env: { auth: resolveAuthSettings(authEnv) }, log: quiet }) });
  const signedIn = (session) => !!users.getSessionUser(session.token);
  const [old, password] = [users.createSession(member.id), users.createSession(local.id)];
  start(SSO);
  const hoursLeft = ({ id }) => Math.round((Date.parse(db.sql.prepare('SELECT expires_at FROM sessions WHERE user_id = ?')
    .get(id).expires_at) - Date.now()) / 3_600_000);
  assert.deepEqual([member, local].map(hoursLeft), [24, 720]);
  const current = users.createSsoSession(member.id);
  start(SSO);
  assert.deepEqual([old, current].map(signedIn), [true, true], 'an ordinary restart ends nothing');
  start({ ...SSO, OIDC_ALLOWED_GROUPS: 'board' });
  assert.deepEqual([old, current, password].map(signedIn), [false, false, true]);
});

test('rules changed in the dashboard are not taken for new ones at the next start', async (t) => {
  const { db, users, admin, send, cookieOf } = await setup(t, SSO);
  assert.equal((await send('PUT', '/system/auth', { allowedGroups: ['board'] }, cookieOf(admin))).status, 200);
  const member = users.createSsoUser({ username: 'jo', email: null, issuer: 'i', subject: 'jo', isAdmin: false });
  const session = users.createSsoSession(member.id);
  createWebServer({ db, users, oidc: createOidcService({ env: { auth: resolveAuthSettings({ ...SSO, OIDC_ALLOWED_GROUPS: 'board' }) }, log: quiet }) });
  assert.ok(users.getSessionUser(session.token));
});
