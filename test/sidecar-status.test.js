// What the dashboard says about the speech-to-text sidecar is asked for when it
// is shown, also for a sidecar that Parley did not start.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { SidecarController, sidecarEnvironment } from '../src/sidecar-controller.js';

const refused = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('x'), { code: 'ECONNREFUSED' }) });

// A sidecar whose /health reply the test sets, seen through a controller that
// cannot manage it (as in Docker).
function external() {
  let now = 1_000_000;
  const state = { reply: { status: 'ok' }, calls: 0 };
  const fetch = async () => {
    state.calls += 1;
    if (state.reply instanceof Error) throw state.reply;
    return { ok: true, json: async () => state.reply };
  };
  const sc = new SidecarController({ sttUrl: 'http://sidecar:8000', deps: { fetch, exists: () => false, now: () => now } });
  return { sc, state, later: () => { now += 6_000; } };
}

test('a sidecar in its own container is found, with the device it uses', async () => {
  const { sc, state, later } = external();
  assert.deepEqual((({ state: s, external: e, device }) => ({ s, e, device }))(await sc.refresh()), { s: 'running', e: true, device: null });
  state.reply = { status: 'ok', device: 'cpu', compute: 'int8', model: 'small', batch_size: 4 }; // a model is loaded now
  later();
  assert.equal((await sc.refresh()).device, 'cpu');
});

test('a sidecar that stopped is no longer shown as running, and comes back by itself', async () => {
  const { sc, state, later } = external();
  await sc.refresh();
  state.reply = refused();
  later();
  const gone = await sc.refresh();
  assert.deepEqual([gone.state, gone.running, gone.device], ['stopped', false, null]);
  assert.match(gone.error, /stopped answering/);
  state.reply = { status: 'ok' };
  later();
  const back = await sc.refresh();
  assert.deepEqual([back.state, back.error], ['running', null]);
});

test('a slow answer is not taken for a stopped sidecar', async () => {
  const { sc, state, later } = external();
  await sc.refresh();
  state.reply = new DOMException('timed out', 'TimeoutError');
  later();
  assert.equal((await sc.refresh()).state, 'running');
});

test('the sidecar is asked at most every five seconds, however many pages are open', async () => {
  const { sc, state, later } = external();
  await Promise.all([sc.refresh(), sc.refresh(), sc.refresh()]);
  await sc.refresh();
  assert.equal(state.calls, 1);
  later();
  await sc.refresh();
  assert.equal(state.calls, 2);
});

test('a sidecar that reports a problem says which', async () => {
  const { sc, state } = external();
  state.reply = { status: 'degraded', reason: 'The last 3 transcriptions failed: CUDA error' };
  const status = await sc.refresh();
  assert.equal(status.state, 'running');
  assert.match(status.error, /CUDA error/);
});

test('refreshing never interferes with a sidecar that is starting or stopping', async () => {
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true });
  let up = false;
  const sc = new SidecarController({ sttUrl: 'http://127.0.0.1:8000', deps: { exists: () => true, pollMs: 5, spawn: () => child,
    fetch: async () => { if (!up) throw refused(); return { ok: true, json: async () => ({ status: 'ok' }) }; } } });
  const starting = sc.start();
  assert.notEqual((await sc.refresh()).state, 'running');
  up = true;
  assert.equal((await starting).ok, true);
  const stopping = sc.stop(); // the process still answers while it shuts down
  assert.equal((await sc.refresh()).state, 'stopped');
  child.emit('exit', 0);
  await stopping;
});

test('the sidecar process gets its own settings, and none of the keys of Parley', () => {
  const env = sidecarEnvironment({
    PATH: '/bin', HOME: '/home/x', LANG: 'C', HTTPS_PROXY: 'http://proxy', STT_DEVICE: 'cuda', STT_API_KEY: 'shared', HF_TOKEN: 'hf',
    CUDA_VISIBLE_DEVICES: '0', LD_LIBRARY_PATH: '/cuda', TORCH_HOME: '/torch', OMP_NUM_THREADS: '4',
    DISCORD_TOKEN: 'secret', OPENAI_API_KEY: 'secret', GEMINI_API_KEY: 'secret', OIDC_CLIENT_SECRET: 'secret', AWS_SECRET_ACCESS_KEY: 'secret',
  });
  assert.equal(Object.values(env).includes('secret'), false, JSON.stringify(env));
  for (const name of ['PATH', 'HOME', 'LANG', 'HTTPS_PROXY', 'STT_DEVICE', 'STT_API_KEY', 'HF_TOKEN', 'CUDA_VISIBLE_DEVICES', 'LD_LIBRARY_PATH', 'TORCH_HOME', 'OMP_NUM_THREADS']) {
    assert.ok(env[name], name);
  }
});
