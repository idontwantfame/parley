// Every route that changes something needs an admin, unless it is listed here.
// The routes are read from the router itself, so a new one is covered too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { openDb } from '../src/store/db.js';
import { installUsers } from '../src/store/users.js';
import { apiRouter } from '../src/web/api.js';
import { authRouter } from '../src/web/auth.js';
import { createOidcService } from '../src/web/oidc-service.js';
import { resolveAuthSettings } from '../src/config/auth-settings.js';
import { createQuestionLimit } from '../src/campaign/question-limit.js';

const quiet = { info() {}, warn() {}, error() {}, log() {} };

// Open to every signed-in member, on purpose.
const OPEN_TO_MEMBERS = new Set([
  'POST /guilds/:g/meetings/:id/ask', 'POST /campaigns/:id/ask', 'POST /campaigns/:id/recap', // questions (limited per minute)
  'PATCH /guilds/:g/config', // everyday settings only: the admin fields are tested in api-guards.test.js
  'POST /auth/login', 'POST /auth/logout', 'POST /auth/password', // one's own session and password
]);

function setup(t, { questionLimit } = {}) {
  const db = openDb(':memory:');
  const users = installUsers(db, { log: quiet });
  const member = users.createUser({ username: 'member', password: 'password-1' });
  const oidc = createOidcService({ env: { auth: resolveAuthSettings({}) }, envPath: '/nonexistent/.env', log: quiet });
  const routers = [
    apiRouter({ db, users, oidc, questionLimit, bot: { client: null }, sidecar: { managed: () => true, status: () => ({}) } }),
    authRouter({ users, oidc }),
  ];
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.authResolved = true; req.user = member; next(); });
  for (const router of routers) app.use('/api', router);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  const id = Number(db.createMeeting({ guildId: 'g1', channelId: 'c', channelName: 'Voice', startedAt: '2026-03-04T05:06:07Z' }));
  db.addUtterance({ meetingId: id, userId: 'u1', displayName: 'Alice', startMs: 1, endMs: 2, text: 'hello' });
  db.setMeetingStatus(id, 'done');
  const send = async (method, path, body = {}) => {
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    return fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
      method, headers: { 'content-type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(body) });
  };
  const routes = routers.flatMap((router) => router.stack).filter((layer) => layer.route)
    .flatMap(({ route }) => Object.keys(route.methods).map((method) => ({ method: method.toUpperCase(), path: String(route.path) })));
  return { db, id, routes, send };
}

test('a normal member is refused by every route that changes something, except the listed ones', async (t) => {
  const { routes, send } = setup(t);
  const changing = routes.filter(({ method }) => method !== 'GET');
  assert.ok(changing.length > 30, `found only ${changing.length} routes`);
  const open = [];
  for (const { method, path } of changing) {
    const res = await send(method, path.replace(/:g\b/, 'g1').replace(/:\w+/g, '1'));
    await res.arrayBuffer();
    if (res.status !== 403) open.push(`${method} ${path}`);
  }
  assert.deepEqual(open.sort(), [...OPEN_TO_MEMBERS].sort());
});

test('questions from the dashboard share one limit, and a refused one never reaches the model', async (t) => {
  let now = 0;
  const limit = createQuestionLimit({ max: 2, now: () => now });
  const { db, id, send } = setup(t, { questionLimit: limit });
  db.upsertGuild('g1', 'Guild');
  db.sql.prepare(`INSERT INTO guild_config (guild_id, summarizer_provider) VALUES ('g1', 'fake')`).run();
  const campaign = Number(db.createCampaign({ guildId: 'g1', name: 'Campaign' }));
  const ask = (path, body = { question: 'What was decided?' }) => send('POST', path, body).then((res) => res.status);
  assert.equal(await ask(`/guilds/g1/meetings/${id}/ask`, { question: ' ' }), 400, 'not counted');
  assert.equal(await ask(`/guilds/g1/meetings/${id}/ask`), 200);
  await ask(`/campaigns/${campaign}/ask`);
  const refused = await send('POST', `/campaigns/${campaign}/recap`);
  assert.equal(refused.status, 429);
  assert.match((await refused.json()).error, /2 questions per minute/);
  assert.equal(await ask(`/guilds/g1/meetings/${id}/ask`), 429);
  now = 60_000;
  assert.equal(await ask(`/guilds/g1/meetings/${id}/ask`), 200);
});
