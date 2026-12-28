// Loaded before every test file (see the "test" script in package.json).
//
// The app reads its settings when src/config/env.js is imported, and in a local
// installation the repository folder is also the data folder. Without this file
// a test run would use the real .env and work on the real recordings.
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP_SETTINGS = /^(DISCORD|GEMINI|OPENAI|OPENCODE|OPENROUTER|OLLAMA|OIDC|STT|WEB|IMPORT|AUDIO|MEETING|FAILED|HF)_|^(PUBLIC_URL|PASSWORD_LOGIN|AUTO_EXPORT|TRUSTED_PROXY|ALLOW_REMOTE_STT|DEBUG_VOICE)$/;
for (const name of Object.keys(process.env)) {
  if (APP_SETTINGS.test(name)) delete process.env[name];
}

const root = mkdtempSync(join(tmpdir(), 'parley-test-'));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
Object.assign(process.env, {
  PARLEY_ISOLATED: '1', // env.js: do not read the .env in the current folder
  DATA_DIR: root,
  EXPORT_DIR: join(root, 'exports'),
  PARLEY_ENV_FILE: join(root, '.env'),
});

// Tests may only talk to servers they start themselves.
const LOCAL_HOST = /^(localhost|127(\.\d{1,3}){3}|::1|::ffff:127(\.\d{1,3}){3})$/i;
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function connectLocally(...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0]; // net.connect passes [options, callback]
  const options = first !== null && typeof first === 'object' ? first : { port: first, host: args[1] };
  const host = typeof options.host === 'string' ? options.host : 'localhost';
  if (options.path || LOCAL_HOST.test(host)) return connect.apply(this, args);
  process.nextTick(() => this.destroy(new Error(`Tests must not connect to ${host}.`)));
  return this;
};

// Node 22 cancels a test that waits for an unref'd timer once nothing else keeps
// the process running; Node 24 waits for it. A timer per test makes both wait.
if (process.env.NODE_TEST_CONTEXT && process.argv[1]) { // not in a script that a test starts
  const { afterEach, beforeEach } = await import('node:test');
  const running = [];
  beforeEach(() => { running.push(setInterval(() => {}, 60_000)); });
  afterEach(() => { clearInterval(running.pop()); });
}
