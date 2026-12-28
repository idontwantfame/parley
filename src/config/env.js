import { existsSync } from 'node:fs';
import { join } from 'node:path';
import dotenv from 'dotenv';
import { parseBool, resolveAuthSettings } from './auth-settings.js';
const REQUIRED = ['DISCORD_TOKEN', 'DISCORD_CLIENT_ID'];
export const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434';
export const DEFAULT_STT_URL = 'http://127.0.0.1:8000';
const DEFAULT_WEB_PORT = 3000;
export function resolveDataDir(env = process.env, exists = existsSync, cwd = process.cwd()) {
  if (env.DATA_DIR) return env.DATA_DIR;
  if (exists('/data')) return '/data';
  return cwd;
}
// The single .env the app reads at boot AND writes to from the web UI. Lives in
// DATA_DIR so edits persist across restarts (critical when DATA_DIR is a Docker
// volume; in local dev DATA_DIR is the cwd, so this is just ./.env as before).
export function resolveEnvFile(env = process.env) {
  return env.PARLEY_ENV_FILE || join(resolveDataDir(env), '.env');
}

export function resolveRecordingNickname(env = process.env) {
  const nickname = env.DISCORD_RECORDING_NICKNAME?.trim();
  if (nickname && Array.from(nickname).length <= 32 && !/[\u0000-\u001f\u007f]/.test(nickname)) {
    return nickname;
  }
  return '[REC] Meeting Bot';
}
// Tests set PARLEY_ISOLATED (test/setup.mjs) and get no settings from .env.
// Without it a test run would work on the real data folder and API keys.
const isolated = process.env.PARLEY_ISOLATED === '1';
if (process.env.NODE_TEST_CONTEXT && !isolated) {
  throw new Error('Refusing to run tests on live settings. Use "npm test", or "node --import ./test/setup.mjs --test <file>" for one file.');
}
// Load the cwd .env first (back-compat / `node --env-file`), then overlay the
// persistent DATA_DIR/.env so values saved from the web UI win.
// PASSWORD_LOGIN=true is the exception: it is the way back in while the identity
// provider is down, so it wins wherever the person running Parley set it.
const passwordLoginOn = () => parseBool(process.env.PASSWORD_LOGIN, false);
let passwordLoginForced = passwordLoginOn();
if (!isolated) dotenv.config({ override: true });
{
  const dataEnv = resolveEnvFile();
  if (dataEnv !== join(process.cwd(), '.env')) passwordLoginForced ||= passwordLoginOn();
  if (existsSync(dataEnv)) dotenv.config({ path: dataEnv, override: true });
}
if (passwordLoginForced) process.env.PASSWORD_LOGIN = 'true';
export function hasDiscordCreds(env = config) {
  return !!(env.discordToken && env.discordClientId);
}
export function validateEnv(env = process.env) {
  const empty = REQUIRED.filter((k) => !env[k] || env[k].trim() === '');
  if (empty.length) throw new Error(`Missing or empty required env: ${empty.join(', ')}`);
  return true;
}

// Imported recordings (dashboard upload → local sidecar). Uploads wait in
// DATA_DIR/imports/ until converted; anything left there at boot is stale.
export const IMPORT_UPLOADS_DIR = 'imports';
export const DEFAULT_IMPORT_MAX_BYTES = 2 * 1024 ** 3; // 2 GiB
export const DEFAULT_IMPORT_STT_TIMEOUT_MS = 3 * 60 * 60 * 1000; // 3 hours

function positiveInt(value, fallback) {
  const text = String(value ?? '').trim();
  const n = Number(text);
  return /^\d+$/.test(text) && Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

export function resolveImportLimits(env = process.env) {
  return {
    importMaxBytes: positiveInt(env.IMPORT_MAX_BYTES, DEFAULT_IMPORT_MAX_BYTES),
    importSttTimeoutMs: positiveInt(env.IMPORT_STT_TIMEOUT_MS, DEFAULT_IMPORT_STT_TIMEOUT_MS),
  };
}

export const withoutTrailingSlashes = (url) => url.replace(/\/+$/, '');

export function resolveSttUrl(env = process.env) {
  return withoutTrailingSlashes(env.STT_URL?.trim() || DEFAULT_STT_URL);
}

/**
 * The dashboard's port. A port that was chosen is the only one tried: others may
 * count on it (a published Docker port, a reverse proxy). Only the default moves
 * to the next free port.
 */
export function resolveWebPort(env = process.env) {
  const text = env.WEB_UI_PORT?.trim();
  if (!text) return { port: DEFAULT_WEB_PORT, maxAttempts: undefined };
  const port = Number(text);
  if (!/^\d+$/.test(text) || port < 1 || port > 65_535) {
    throw new Error(`WEB_UI_PORT is "${text}". Use a port number from 1 to 65535.`);
  }
  return { port, maxAttempts: 1 };
}

// Recordings are deleted by these settings, so a typo ("90d") must not silently
// become some other number of days.
function retentionDays(name, fallback) {
  const text = process.env[name]?.trim();
  if (!text) return fallback;
  if (/^\d+$/.test(text) && Number.isSafeInteger(Number(text))) return Number(text);
  throw new Error(`${name} is "${text}". Use a whole number of days, for example ${fallback || 30}, or 0 to keep everything.`);
}

export const config = {
  dataDir: resolveDataDir(),
  exportDir: process.env.EXPORT_DIR || join(resolveDataDir(), 'exports'),
  autoExport: !['0', 'false'].includes((process.env.AUTO_EXPORT || '').toLowerCase()),
  audioRetentionDays: retentionDays('AUDIO_RETENTION_DAYS', 30),
  failedAudioRetentionDays: retentionDays('FAILED_AUDIO_RETENTION_DAYS', 30),
  meetingRetentionDays: retentionDays('MEETING_RETENTION_DAYS', 0),
  discordToken: process.env.DISCORD_TOKEN,
  discordClientId: process.env.DISCORD_CLIENT_ID,
  recordingNickname: resolveRecordingNickname(),
  notesBaseUrl: process.env.WEB_PUBLIC_URL?.trim(),
  sttUrl: resolveSttUrl(),
  // Optional shared secret the sidecar requires (sent as a Bearer token).
  sttApiKey: process.env.STT_API_KEY?.trim() || undefined,
  gemini: { apiKey: process.env.GEMINI_API_KEY },
  openai: { apiKey: process.env.OPENAI_API_KEY, baseUrl: process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1' },
  opencode: { apiKey: process.env.OPENCODE_API_KEY, baseUrl: process.env.OPENCODE_BASE_URL || 'https://opencode.ai/zen/go/v1' },
  openrouter: { apiKey: process.env.OPENROUTER_API_KEY, baseUrl: process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1' },
  ollama: { url: withoutTrailingSlashes(process.env.OLLAMA_URL || DEFAULT_OLLAMA_URL) },
  ...resolveImportLimits(),
  // Dashboard sign-in (SSO + password login). Replaced as a whole, never
  // mutated, when the dashboard saves new settings (src/store/oidc-settings.js).
  auth: resolveAuthSettings(),
  passwordLoginForced,
};
