// User accounts + login sessions for the web dashboard.
//
// Self-hosted and dependency-free: passwords are hashed with Node's built-in
// scrypt (salt per user, constant-time compare), sessions are opaque random
// tokens stored server-side and referenced by an httpOnly cookie. No JWTs, no
// external auth service — everything lives in the same SQLite db as meetings.
//
// On first run an `admin` account is seeded with a random password printed
// once to the server log, so a fresh self-hoster can sign in right away (and
// must then choose their own); there is no well-known default password. Admins
// can add more users (email + password); any user can change their own password.
// Accounts can also be linked to an OpenID Connect identity (issuer + subject,
// see src/web/oidc.js); SSO-only accounts store an unusable password hash.

import { createHash, randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { withUpgradeLock } from './migrations.js';

const scryptAsync = promisify(scrypt);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  email TEXT,
  password_hash TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  must_change_password INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY, value TEXT NOT NULL
);
`;

// Stored instead of a hash for accounts created by single sign-on. It is not a
// `scrypt$…` value, so verifyPassword can never match it (not even '').
const UNUSABLE_PASSWORD = '!sso';
const PASSWORD_SCHEME = 'scrypt$';

const SCRYPT_KEYLEN = 64;
// 15 random bytes → 20 base64url characters for the first-run admin password.
const FIRST_RUN_PASSWORD_BYTES = 15;
// app_settings key marking an install whose seeded password went to the log
// (older versions seeded admin/admin and never set it).
const FIRST_RUN_MARKER = 'first_run_password_in_log';
// app_settings key: which sign-in rules the current SSO sessions were granted under.
const SSO_RULES = 'sso_rules';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const SSO_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
// Usernames longer than this are rejected at creation and at login (so a huge
// login body never reaches the rate limiter or the database).
export const USERNAME_MAX = 64;
// Session rows store this prefix + the token's SHA-256, never the token itself,
// so a leaked database or backup cannot be replayed as live cookies.
const SESSION_HASH_PREFIX = 'sha256:';
const hashToken = (token) => `${SESSION_HASH_PREFIX}${createHash('sha256').update(String(token)).digest('hex')}`;

// scrypt hash, stored as `scrypt$<saltHex>$<hashHex>` so the algorithm is
// self-describing (lets us migrate later without guessing).
export function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = scryptSync(String(password), salt, SCRYPT_KEYLEN);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

// Async (libuv threadpool) so a login never blocks the event loop.
export async function verifyPassword(password, stored) {
  if (typeof stored !== 'string') return false;
  const [scheme, saltHex, hashHex] = stored.split('$');
  if (scheme !== 'scrypt' || !saltHex || !hashHex) return false;
  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(hashHex, 'hex');
  let actual;
  try { actual = await scryptAsync(String(password), salt, expected.length); }
  catch { return false; }
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// Unknown usernames are verified against this throwaway hash so they cost the
// same scrypt work as real ones (no username enumeration by response time).
let dummyHash = null;
const getDummyHash = () => (dummyHash ??= hashPassword(randomBytes(16).toString('hex')));

// One-time migration: hash any session tokens stored in plaintext by older
// versions, so existing logins survive the switch to hashed storage.
function hashLegacySessions(sql) {
  const legacy = sql.prepare(`SELECT token FROM sessions WHERE token NOT LIKE ?`).all(`${SESSION_HASH_PREFIX}%`);
  if (legacy.length === 0) return;
  const update = sql.prepare(`UPDATE sessions SET token = ? WHERE token = ?`);
  sql.exec('BEGIN');
  try {
    for (const { token } of legacy) update.run(hashToken(token), token);
    sql.exec('COMMIT');
  } catch (e) { sql.exec('ROLLBACK'); throw e; }
}

// Adds the nullable SSO identity columns to an existing users table (rows are
// untouched). SQLite treats NULLs as distinct, so the unique index only
// constrains linked accounts: one local account per (issuer, subject).
function migrateOidcColumns(sql) {
  const cols = sql.prepare(`PRAGMA table_info(users)`).all().map((c) => c.name);
  if (!cols.includes('oidc_issuer')) sql.exec(`ALTER TABLE users ADD COLUMN oidc_issuer TEXT`);
  if (!cols.includes('oidc_subject')) sql.exec(`ALTER TABLE users ADD COLUMN oidc_subject TEXT`);
  sql.exec(`CREATE UNIQUE INDEX IF NOT EXISTS users_oidc_identity ON users(oidc_issuer, oidc_subject)`);
}

const PUBLIC_COLS = `id, username, email, is_admin AS isAdmin, must_change_password AS mustChangePassword,
  created_at AS createdAt, (oidc_subject IS NOT NULL) AS sso,
  (substr(password_hash, 1, ${PASSWORD_SCHEME.length}) = '${PASSWORD_SCHEME}') AS hasPassword`;
function publicUser(row) {
  if (!row) return null;
  return { ...row, isAdmin: !!row.isAdmin, mustChangePassword: !!row.mustChangePassword,
    sso: !!row.sso, hasPassword: !!row.hasPassword };
}
const isUsableHash = (hash) => typeof hash === 'string' && hash.startsWith(PASSWORD_SCHEME);

const randomFirstRunPassword = () => randomBytes(FIRST_RUN_PASSWORD_BYTES).toString('base64url');

function logFirstRunPassword(log, username, password) {
  const rule = '='.repeat(72);
  log.warn([
    rule,
    '[auth] First run: created the dashboard administrator account.',
    `[auth]   username: ${username}`,
    `[auth]   password: ${password}`,
    '[auth] Sign in with it and choose your own password (you will be asked to).',
    '[auth] It is shown only this once.',
    rule,
  ].join('\n'));
}

export function normalizeUsername(name) {
  return String(name ?? '').trim().toLowerCase();
}

// Attach user/session helpers onto an open db handle (the object returned by
// openDb). Idempotent: creates the tables and seeds the first admin once.
// `firstRunPassword` (tests) replaces the random first-run password.
export function installUsers(db, { now = () => new Date().toISOString(), firstRunPassword = null, log = console } = {}) {
  const sql = db.sql;
  withUpgradeLock(sql, () => {
    sql.exec(SCHEMA);
    migrateOidcColumns(sql);
  });
  hashLegacySessions(sql);

  const api = {
    // ── Users ───────────────────────────────────────────────────────────────
    countUsers() {
      return sql.prepare(`SELECT COUNT(*) AS c FROM users`).get().c;
    },
    listUsers() {
      return sql.prepare(`SELECT ${PUBLIC_COLS} FROM users ORDER BY id`).all().map(publicUser);
    },
    getUser(id) {
      return publicUser(sql.prepare(`SELECT ${PUBLIC_COLS} FROM users WHERE id = ?`).get(id));
    },
    getUserByUsername(username) {
      return sql.prepare(`SELECT * FROM users WHERE username = ?`).get(normalizeUsername(username));
    },
    // Create a user. Throws on a duplicate username (caller maps to a 409).
    createUser({ username, email = null, password, isAdmin = false, mustChangePassword = false }) {
      const uname = normalizeUsername(username);
      if (!uname) throw new Error('Username is required.');
      if (uname.length > USERNAME_MAX) throw new Error(`Usernames are at most ${USERNAME_MAX} characters.`);
      if (!password) throw new Error('Password is required.');
      if (this.getUserByUsername(uname)) throw new Error('That username is already taken.');
      const r = sql.prepare(
        `INSERT INTO users (username, email, password_hash, is_admin, must_change_password, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(uname, email || null, hashPassword(password), isAdmin ? 1 : 0, mustChangePassword ? 1 : 0, now());
      return this.getUser(r.lastInsertRowid);
    },
    // Create an account for a first-time single sign-on user. It has no usable
    // password (an admin may set one later). Throws on a duplicate username or
    // an already-linked identity.
    createSsoUser({ username, email = null, issuer, subject, isAdmin = false }) {
      const uname = normalizeUsername(username);
      if (!uname || uname.length > USERNAME_MAX) throw new Error('Invalid username.');
      if (!issuer || !subject) throw new Error('An SSO identity is required.');
      if (this.getUserByUsername(uname)) throw new Error('That username is already taken.');
      const r = sql.prepare(
        `INSERT INTO users (username, email, password_hash, is_admin, must_change_password, created_at, oidc_issuer, oidc_subject)
         VALUES (?, ?, ?, ?, 0, ?, ?, ?)`
      ).run(uname, email || null, UNUSABLE_PASSWORD, isAdmin ? 1 : 0, now(), issuer, subject);
      return this.getUser(r.lastInsertRowid);
    },
    getUserByOidc(issuer, subject) {
      if (!issuer || !subject) return null;
      return publicUser(sql.prepare(`SELECT ${PUBLIC_COLS} FROM users WHERE oidc_issuer = ? AND oidc_subject = ?`)
        .get(issuer, subject));
    },
    // The linked identity of an account, or null. Internal: never sent to clients.
    oidcIdentity(userId) {
      const row = sql.prepare(`SELECT oidc_issuer AS issuer, oidc_subject AS subject FROM users WHERE id = ?`).get(userId);
      return row?.subject ? row : null;
    },
    // Link a local account to an SSO identity. The user must not be forced to
    // set a password afterwards, so a pending forced change is lifted — and the
    // temporary password it guarded (e.g. the seeded first-run one) is retired
    // rather than left usable without that gate. A real password is kept.
    linkOidc(userId, issuer, subject) {
      sql.prepare(`UPDATE users SET oidc_issuer = ?, oidc_subject = ?,
          password_hash = CASE WHEN must_change_password = 1 THEN ? ELSE password_hash END,
          must_change_password = 0
        WHERE id = ?`).run(issuer, subject, UNUSABLE_PASSWORD, userId);
      return this.getUser(userId);
    },
    findUsersByEmail(email) {
      const value = String(email ?? '').trim();
      if (!value) return [];
      return sql.prepare(`SELECT ${PUBLIC_COLS} FROM users WHERE lower(email) = lower(?) ORDER BY id`).all(value).map(publicUser);
    },
    setPassword(userId, password) {
      if (!password) throw new Error('Password is required.');
      sql.prepare(`UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?`)
        .run(hashPassword(password), userId);
    },
    updateUser(userId, { email, isAdmin } = {}) {
      const fields = [];
      const args = [];
      if (email !== undefined) { fields.push('email = ?'); args.push(email || null); }
      if (isAdmin !== undefined) { fields.push('is_admin = ?'); args.push(isAdmin ? 1 : 0); }
      if (!fields.length) return this.getUser(userId);
      args.push(userId);
      sql.prepare(`UPDATE users SET ${fields.join(', ')} WHERE id = ?`).run(...args);
      return this.getUser(userId);
    },
    deleteUser(userId) {
      sql.exec('BEGIN');
      try {
        sql.prepare(`DELETE FROM sessions WHERE user_id = ?`).run(userId);
        sql.prepare(`DELETE FROM users WHERE id = ?`).run(userId);
        sql.exec('COMMIT');
      } catch (e) { sql.exec('ROLLBACK'); throw e; }
    },
    countAdmins() {
      return sql.prepare(`SELECT COUNT(*) AS c FROM users WHERE is_admin = 1`).get().c;
    },
    // True while any admin still carries the seeded default password (the UI uses
    // this to show the login-screen hint only when it's actually relevant).
    defaultPasswordActive() {
      return sql.prepare(
        `SELECT COUNT(*) AS c FROM users WHERE is_admin = 1 AND must_change_password = 1`
      ).get().c > 0;
    },
    // True for installs whose first admin password was random and printed to
    // the server log (so the login hint points there, not at admin/admin).
    firstRunPasswordInLog() {
      return sql.prepare(`SELECT value FROM app_settings WHERE key = ?`).get(FIRST_RUN_MARKER)?.value === '1';
    },

    // ── Auth ────────────────────────────────────────────────────────────────
    // Verify credentials; resolves to the public user on success, else null.
    // Accounts without a usable password (SSO-only) cost the same scrypt work as
    // unknown names, so timing reveals neither.
    async authenticate(username, password) {
      const row = this.getUserByUsername(username);
      const usable = isUsableHash(row?.password_hash);
      const valid = await verifyPassword(password, usable ? row.password_hash : getDummyHash());
      if (!row || !usable || !valid) return null;
      // The password may have been changed while it was checked. What was gained
      // with the old one must not outlive the change, so the check no longer counts.
      if (this.getUserByUsername(username)?.password_hash !== row.password_hash) return null;
      return this.getUser(row.id);
    },

    // ── Sessions ──────────────────────────────────────────────────────────────
    // Creating a session (login, password change) also purges expired ones.
    createSession(userId, ttlMs = SESSION_TTL_MS) {
      this.purgeExpiredSessions();
      const token = randomBytes(32).toString('hex');
      const created = now();
      const expires = new Date(Date.now() + ttlMs).toISOString();
      sql.prepare(`INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)`)
        .run(hashToken(token), userId, created, expires);
      return { token, expiresAt: expires };
    },
    // Groups and admin rights from the identity provider are only checked at
    // sign-in, so these sessions are short.
    createSsoSession(userId) { return this.createSession(userId, SSO_SESSION_TTL_MS); },
    // Resolve a session token to its public user, or null if missing/expired.
    getSessionUser(token) {
      if (!token) return null;
      const row = sql.prepare(`SELECT user_id, expires_at FROM sessions WHERE token = ?`).get(hashToken(token));
      if (!row) return null;
      if (new Date(row.expires_at).getTime() <= Date.now()) {
        this.deleteSession(token);
        return null;
      }
      return this.getUser(row.user_id);
    },
    deleteSession(token) {
      if (token) sql.prepare(`DELETE FROM sessions WHERE token = ?`).run(hashToken(token));
    },
    deleteUserSessions(userId) {
      sql.prepare(`DELETE FROM sessions WHERE user_id = ?`).run(userId);
    },
    // When password sign-in is switched off: end every session of accounts not
    // linked to SSO (they could not sign in again anyway), except `keepUserId`.
    revokePasswordOnlySessions(keepUserId = null) {
      sql.prepare(`DELETE FROM sessions WHERE user_id IS NOT ?
        AND user_id IN (SELECT id FROM users WHERE oidc_subject IS NULL)`).run(keepUserId);
    },
    // The rules for single sign-on changed: linked accounts must sign in again
    // under the new ones, except `keepUserId` (the admin who changed them).
    revokeSsoSessions(keepUserId = null) {
      sql.prepare(`DELETE FROM sessions WHERE user_id IS NOT ?
        AND user_id IN (SELECT id FROM users WHERE oidc_subject IS NOT NULL)`).run(keepUserId);
    },
    // The sign-in rules (settingsFingerprint) the current SSO sessions belong to.
    rememberSsoRules(fingerprint) {
      sql.prepare(`INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)`).run(SSO_RULES, fingerprint);
    },
    // At a start: end SSO sessions when the rules were changed in the settings
    // file. The first time, they come from an older version, which let them last
    // 30 days: they get the time a new one would.
    applySsoRules(fingerprint) {
      const known = sql.prepare(`SELECT value FROM app_settings WHERE key = ?`).get(SSO_RULES)?.value;
      if (known === fingerprint) return;
      if (known) this.revokeSsoSessions();
      else this.shortenSsoSessions();
      this.rememberSsoRules(fingerprint);
    },
    shortenSsoSessions() {
      const latest = new Date(Date.now() + SSO_SESSION_TTL_MS).toISOString();
      sql.prepare(`UPDATE sessions SET expires_at = ? WHERE expires_at > ?
        AND user_id IN (SELECT id FROM users WHERE oidc_subject IS NOT NULL)`).run(latest, latest);
    },
    purgeExpiredSessions() {
      // Real clock, matching how createSession computes expires_at.
      sql.prepare(`DELETE FROM sessions WHERE expires_at <= ?`).run(new Date().toISOString());
    },
  };

  // Seed the first admin the first time the app boots with no users, so a fresh
  // self-hoster can sign in right away with the password from the log. Flagged
  // must_change_password: the dashboard stays locked until they choose their own.
  if (api.countUsers() === 0) {
    const password = firstRunPassword ?? randomFirstRunPassword();
    const admin = api.createUser({ username: 'admin', email: null, password, isAdmin: true, mustChangePassword: true });
    sql.prepare(`INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, '1')`).run(FIRST_RUN_MARKER);
    logFirstRunPassword(log, admin.username, password);
  }

  return api;
}
