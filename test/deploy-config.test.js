// Supply-chain and container hardening in the deployment files (plain-text
// checks: no YAML parser needed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const pathOf = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url));
const read = (path) => readFileSync(pathOf(path), 'utf8');
const WORKFLOWS = readdirSync(pathOf('.github/workflows')).map((name) => `.github/workflows/${name}`);

// The lines below `key:` that are indented deeper than it (a compose service, a
// workflow job), without comments. Fails when the key is missing.
function block(text, key, indent = 2) {
  const lines = text.split('\n').filter((line) => !/^\s*#/.test(line));
  const start = lines.findIndex((line) => new RegExp(`^ {${indent}}${key}:\\s*$`).test(line));
  assert.ok(start >= 0, `no "${key}:" block`);
  const length = lines.slice(start + 1).findIndex((line) => line.trim() && line.search(/\S/) <= indent);
  return lines.slice(start + 1, length < 0 ? undefined : start + 1 + length).join('\n');
}

test('every third-party action is pinned to a full commit SHA', () => {
  for (const file of WORKFLOWS) {
    const uses = [...read(file).matchAll(/^\s*(?:-\s*)?uses:\s*(\S+)/gm)].map((m) => m[1]);
    for (const ref of uses.filter((u) => !u.startsWith('./'))) {
      assert.match(ref, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, `${file}: ${ref}`);
    }
  }
});

test('images are published only after the tests pass', () => {
  const publish = read('.github/workflows/publish-images.yml');
  assert.match(publish, /uses:\s*\.\/\.github\/workflows\/ci\.yml/);
  assert.match(publish, /needs:\s*\[?\s*tests/);
  assert.match(read('.github/workflows/ci.yml'), /workflow_call:/);
});

test('the Dockerfile pins its base image to an exact Node version', () => {
  const froms = [...read('Dockerfile').matchAll(/^FROM\s+(\S+)/gm)].map((m) => m[1]);
  assert.ok(froms.length >= 3);
  for (const image of froms) assert.match(image, /^node:\d+\.\d+\.\d+-bookworm-slim$/, image);
});

test('compose drops privileges for both services and passes the optional sidecar key', () => {
  const compose = read('docker-compose.yml');
  assert.equal(compose.match(/no-new-privileges:true/g)?.length, 2);
  assert.equal(compose.match(/cap_drop:\s*\n\s*- ALL/g)?.length, 2);
  for (const cap of ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETUID', 'SETGID']) assert.match(compose, new RegExp(`- ${cap}\\b`));
  assert.match(compose, /STT_API_KEY: \$\{STT_API_KEY:-\}/);
});

// ── Settings that have to reach the sidecar ─────────────────────────────────

const SIDECAR_SETTINGS = ['STT_API_KEY', 'STT_DEVICE', 'STT_COMPUTE', 'STT_BATCH_SIZE', 'STT_MAX_CONCURRENCY',
  'STT_MAX_QUEUE', 'STT_QUEUE_WAIT_SECONDS', 'STT_UPLOAD_IDLE_SECONDS', 'STT_MAX_UPLOAD_BYTES', 'STT_MAX_AUDIO_SECONDS',
  'STT_MAX_DIARIZE_SECONDS', 'HF_TOKEN', 'HF_HUB_OFFLINE'];

test('compose passes every documented sidecar setting to the sidecar', () => {
  const sidecar = block(read('docker-compose.yml'), 'sidecar');
  const example = read('.env.example');
  for (const name of SIDECAR_SETTINGS) {
    // Empty or `auto` when unset, which is also what images before this change understand.
    const fallback = ['STT_DEVICE', 'STT_COMPUTE'].includes(name) ? 'auto' : '';
    assert.ok(sidecar.includes(`${name}: \${${name}:-${fallback}}`), `docker-compose.yml: sidecar needs ${name}`);
    assert.match(example, new RegExp(`^#? ?${name}=`, 'm'), `.env.example: ${name}`);
  }
});

test('a setting the sidecar reads cannot be forgotten in compose', () => {
  const setInCompose = ['STT_HOST', 'STT_PORT', ...SIDECAR_SETTINGS];
  const sources = readdirSync(pathOf('stt_sidecar')).filter((name) => /^(?!test_|conftest).*\.py$/.test(name));
  const names = sources.flatMap((name) => read(`stt_sidecar/${name}`).match(/(?<=["'])(STT|HF)_[A-Z_]+(?=["'])/g) ?? []);
  assert.ok(names.includes('STT_MAX_QUEUE'));
  assert.deepEqual([...new Set(names)].filter((name) => !setInCompose.includes(name)), []);
});

test('the Hugging Face token does not reach the bot', () => {
  assert.match(block(read('docker-compose.yml'), 'bot'), /^ {6}HF_TOKEN: ""$/m); // overrides env_file
});

test('no documented command publishes the sidecar port without an access key', () => {
  const commands = read('README.md').replace(/\\\n\s*/g, ' ').split('\n').filter((line) => /docker run .*:8000\b/.test(line));
  assert.ok(commands.length > 0);
  for (const command of commands) assert.match(command, /-p 127\.0\.0\.1:8000:8000|-e STT_API_KEY=/, command);
});

test('compose checks the health of the bot, and nothing waits for it', () => {
  const compose = read('docker-compose.yml');
  assert.match(block(compose, 'bot'), /healthcheck:\s*\n\s*test: \["CMD", "node", .*http:\/\/127\.0\.0\.1:3000\/healthz/);
  assert.doesNotMatch(compose, /^ {6}bot:\s*\n\s*condition: service_healthy/m);
});

// ── Python packages: what is tested is what is shipped ──────────────────────

const LOCKS = ['requirements.lock.txt', 'requirements-diarize.lock.txt', 'requirements-dev.lock.txt'];
const directPackages = (file) => [...read(`stt_sidecar/${file}`).matchAll(/^([A-Za-z0-9][\w.-]*)/gm)].map((m) => m[1].toLowerCase());
const lockedVersions = (file) => new Map([...read(`stt_sidecar/${file}`).matchAll(/^([\w.-]+)==([\w.]+)/gm)].map((m) => [m[1], m[2]]));

test('sidecar packages are locked to exact versions with hashes', () => {
  for (const file of LOCKS) {
    const entries = read(`stt_sidecar/${file}`).replace(/^\s*#.*\n/gm, '').replace(/\\\n/g, ' ').split('\n').filter((line) => line.trim());
    assert.ok(entries.length > 10, file);
    for (const entry of entries) assert.match(entry, /^[\w.-]+==[\w.]+ .*--hash=sha256:[0-9a-f]{64}/, `${file}: ${entry.slice(0, 80)}`);
  }
});

test('the locks cover the requirements, and CI tests the versions of the image', () => {
  const [image, full, dev] = LOCKS.map(lockedVersions);
  for (const name of directPackages('requirements.txt')) {
    for (const lock of [image, full, dev]) assert.ok(lock.has(name), name);
  }
  for (const name of directPackages('requirements-diarize.txt')) assert.ok(full.has(name), name);
  for (const name of directPackages('requirements-dev.txt')) assert.ok(dev.has(name), name);
  for (const [name, version] of image) assert.equal(dev.get(name), version, name);
  for (const lock of [image, full]) assert.equal(lock.has('pytest'), false); // tests stay out of the images
});

test('the sidecar image installs only locked packages on a base image pinned by digest', () => {
  const dockerfile = read('stt_sidecar/Dockerfile').replace(/^#.*\n/gm, '');
  const froms = [...dockerfile.matchAll(/^FROM\s+(\S+)/gm)].map((m) => m[1]);
  assert.ok(froms.length >= 1);
  for (const image of froms) assert.match(image, /^python:\d+\.\d+\.\d+-slim-bookworm@sha256:[0-9a-f]{64}$/, image);
  const installs = dockerfile.match(/pip install .*/g);
  assert.ok(installs.length >= 2);
  for (const command of installs) assert.match(command, /--require-hashes -r requirements[\w-]*\.lock\.txt/, command);
});

test('CI installs the locked packages on the Python version of the image', () => {
  const [, version] = read('stt_sidecar/Dockerfile').match(/^FROM python:(\d+\.\d+)\./m);
  for (const file of WORKFLOWS) {
    for (const [, used] of read(file).matchAll(/python-version:\s*'?([\d.]+)/g)) assert.equal(used, version, file);
    for (const [command] of read(file).matchAll(/pip install .*/g)) assert.match(command, /--require-hashes -r \S+\.lock\.txt/, file);
  }
  assert.match(block(read('.github/workflows/ci.yml'), 'sidecar-tests'), /requirements-dev\.lock\.txt/);
});

// ── Workflows ───────────────────────────────────────────────────────────────

const PUBLISH = '.github/workflows/publish-images.yml';
const jobNames = (text) => [...text.slice(text.search(/^jobs:/m)).matchAll(/^ {2}([\w-]+):\s*$/gm)].map((m) => m[1]);

test('only the jobs that push may write packages, and every other token is read-only', () => {
  for (const file of WORKFLOWS) {
    const text = read(file);
    assert.match(text, /^permissions:\n {2}contents: read\n(?! )/m, `${file}: workflow permissions`);
    for (const job of jobNames(text)) {
      const writes = /^ {6}\S+: write/m.test(block(text, job));
      assert.equal(writes, file === PUBLISH && ['publish', 'latest'].includes(job), `${file}: ${job}`);
    }
    const checkouts = text.match(/uses: actions\/checkout@.*\n(?: +with:\n)?(?: +persist-credentials: false)?/g) ?? [];
    for (const step of checkouts) assert.match(step, /persist-credentials: false/, `${file}: checkout`);
  }
});

test('an image is pushed only after it was started and answered its health check', () => {
  const publish = block(read(PUBLISH), 'publish');
  const at = (text) => { const i = publish.indexOf(text); assert.ok(i >= 0, text); return i; };
  assert.ok(at('docker build') < at('docker compose up'));
  assert.match(publish, /docker compose up [^\n]*--wait/);
  assert.ok(at('docker compose up') < at('docker login'));
  assert.ok(at('docker login') < at('docker push'));
});

test('the bot and the default sidecar are built for amd64 and arm64 on native runners', () => {
  const entries = block(read(PUBLISH), 'publish').split(/^ {10}- /m).slice(1).map((entry) => ({
    image: entry.match(/package: (\S+)/)[1] + (entry.match(/tag_suffix: (\S+)/)?.[1] ?? ''),
    arch: entry.match(/arch: (\S+)/)[1],
    runner: entry.match(/runner: (\S+)/)[1],
  }));
  assert.deepEqual(entries.map((e) => `${e.image} ${e.arch}`).sort(),
    ['parley amd64', 'parley arm64', 'parley-sidecar amd64', 'parley-sidecar arm64', 'parley-sidecar-full amd64']);
  for (const { arch, runner } of entries) assert.equal(/-arm$/.test(runner), arch === 'arm64', `${arch} on ${runner}`);
});

test('one uninterrupted job moves every latest tag, after all builds succeeded', () => {
  const text = read(PUBLISH);
  const moving = jobNames(text).filter((job) => /:latest/.test(block(text, job)));
  assert.deepEqual(moving, ['latest']);
  const latest = block(text, 'latest');
  assert.match(latest, /^ {4}needs: \[publish\]$/m);
  assert.doesNotMatch(latest, /always\(\)|failure\(\)|cancelled\(\)/);
  for (const tag of ['parley:latest', 'parley-sidecar:latest', 'parley-sidecar:latest-full']) assert.ok(latest.includes(`/${tag}"`), tag);
  assert.doesNotMatch(text, /cancel-in-progress: true/);
});

test('the minimum Node version is the same everywhere, and tested', () => {
  const minimum = JSON.parse(read('package.json')).engines.node.match(/^>=(\d+\.\d+\.\d+)$/)[1];
  const { packages } = JSON.parse(read('package-lock.json'));
  assert.equal(packages[''].engines.node, `>=${minimum}`);
  const order = (version) => version.split('.').reduce((sum, part) => sum * 1000 + Number(part), 0);
  const required = packages['node_modules/@discordjs/voice'].engines.node.match(/^>=(\d+\.\d+\.\d+)$/)[1];
  assert.ok(order(minimum) >= order(required), `@discordjs/voice needs ${required}`);
  assert.ok(order(minimum) >= order('22.16.0'), 'node:sqlite has no full-text search (FTS5) before 22.16.0');
  const short = minimum.replace(/\.0$/, '');
  const stated = [...read('README.md').matchAll(/Node(?:\.js)? (?:>= )?(\d+\.\d+)\b/g)].map((m) => m[1]);
  assert.ok(stated.length >= 3); // the badge, the prerequisites and the tech stack
  for (const version of stated) assert.equal(version, short, 'README.md');
  const job = block(read('.github/workflows/ci.yml'), 'node-tests');
  assert.ok(job.includes(`'${minimum}'`) && job.includes("'24'"), 'CI runs the minimum version and Node 24');
});

test('CI reports coverage and tests and builds the dashboard', () => {
  const ci = read('.github/workflows/ci.yml');
  assert.match(block(ci, 'node-tests'), /npm run test:coverage/);
  const web = block(ci, 'web-tests');
  assert.match(web, /working-directory: web/);
  for (const command of ['npm ci --ignore-scripts', 'npm test', 'npm run build']) assert.ok(web.includes(`run: ${command}\n`) || web.endsWith(`run: ${command}`), command);
});

test('a scheduled workflow runs a real transcription', () => {
  const text = read('.github/workflows/real-transcription.yml');
  assert.match(text, /^ {2}schedule:\n\s+- cron: '/m);
  assert.match(text, /^ {2}workflow_dispatch:/m);
  assert.match(text, /apt-get install .*\bespeak-ng\b.*\bffmpeg\b/);
  assert.match(text, /node scripts\/check-real-transcription\.mjs/);
});

// ── Private files ───────────────────────────────────────────────────────────

test('recordings, keys and database copies are ignored by Git', () => {
  const dir = mkdtempSync(join(tmpdir(), 'parley-ignore-'));
  const git = (...args) => spawnSync('git', ['-c', 'core.excludesFile=/dev/null', '-C', dir, ...args], { encoding: 'utf8' });
  try {
    assert.equal(git('init', '--quiet').status, 0);
    copyFileSync(pathOf('.gitignore'), join(dir, '.gitignore'));
    for (const path of ['imports/upload.m4a', 'backups/meetings-1.db', '.env', '.env.bak', '.env.production', 'web/.env.local',
      'meetings.db', 'meetings.db.bak', 'data/meetings.db-wal']) {
      assert.equal(git('check-ignore', '--quiet', path).status, 0, path);
    }
    for (const path of ['.env.example', 'src/store/db.js']) assert.equal(git('check-ignore', '--quiet', path).status, 1, path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
