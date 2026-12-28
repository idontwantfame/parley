// The test run itself must not touch a live installation (test/setup.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config/env.js';

const file = (path) => new URL(path, import.meta.url).href;
const readConfig = `const { config } = await import(${JSON.stringify(file('../src/config/env.js'))});
  console.log(JSON.stringify({ dataDir: config.dataDir, exportDir: config.exportDir, key: config.openai.apiKey ?? null, token: config.discordToken ?? null }));`;

// A folder that looks like a local installation: .env and data side by side.
function withLiveFolder(run) {
  const live = mkdtempSync(join(tmpdir(), 'parley-live-'));
  try {
    writeFileSync(join(live, '.env'), `OPENAI_API_KEY=live-key\nDISCORD_TOKEN=live-token\nDATA_DIR=${live}\n`);
    mkdirSync(join(live, 'audio', '1'), { recursive: true });
    return run(live);
  } finally {
    rmSync(live, { recursive: true, force: true });
  }
}
const lastLine = (output) => JSON.parse(output.trim().split('\n').at(-1)); // dotenv may print a line first
const runIn = (cwd, args, env = {}) => {
  const { PARLEY_ISOLATED: _isolated, DATA_DIR: _data, EXPORT_DIR: _exports, PARLEY_ENV_FILE: _env, ...rest } = process.env;
  return spawnSync(process.execPath, [...args, '--input-type=module', '-e', readConfig], { cwd, encoding: 'utf8', env: { ...rest, ...env } });
};

test('tests work in a temporary data folder without any provider key', () => {
  assert.ok(config.dataDir.startsWith(tmpdir()), config.dataDir);
  assert.ok(config.exportDir.startsWith(config.dataDir), config.exportDir);
  for (const provider of ['gemini', 'openai', 'opencode', 'openrouter']) assert.equal(config[provider].apiKey, undefined, provider);
  assert.equal(config.discordToken, undefined);
});

test('the test setup ignores the .env and data of the folder the tests are run in', () => {
  withLiveFolder((live) => {
    const result = runIn(live, ['--import', file('./setup.mjs')], { OPENAI_API_KEY: 'exported-key' });
    assert.equal(result.status, 0, result.stderr);
    const seen = lastLine(result.stdout);
    assert.equal(seen.key, null);
    assert.equal(seen.token, null);
    assert.ok(!seen.dataDir.startsWith(live), seen.dataDir);
    assert.ok(!existsSync(seen.dataDir), 'the temporary data folder is removed afterwards');
  });
});

test('a test run without the test setup is refused before it can use live data', () => {
  withLiveFolder((live) => {
    const refused = runIn(live, [], { NODE_TEST_CONTEXT: 'child-v8' });
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /test\/setup\.mjs/);
    const app = runIn(live, [], { NODE_TEST_CONTEXT: '' });
    assert.equal(lastLine(app.stdout).key, 'live-key', 'the app itself still reads .env');
  });
});

test('tests cannot connect to other hosts', async () => {
  await assert.rejects(fetch('https://parley.invalid/'), (err) => /must not connect to parley\.invalid/.test(err.cause?.message));
  await assert.rejects(fetch('http://192.0.2.1/'), (err) => /must not connect to 192\.0\.2\.1/.test(err.cause?.message));
});
