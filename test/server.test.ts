import { tempDir } from './helpers.ts';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { BusyError, type CartJob, type LookupJob } from '../src/carts.ts';
import { loadConfig } from '../src/config.ts';
import { createApp } from '../src/server.ts';
import { ShopError } from '../src/shop.ts';
import { Shots } from '../src/shots.ts';
import { Vault } from '../src/vault.ts';
import { Watches } from '../src/watch.ts';

const keys = { BUYER_WORKER_KEY: 'w'.repeat(32), BUYER_VAULT_KEY: 'v'.repeat(32) };
const dir = tempDir();
const vault = new Vault(dir, 'ab'.repeat(32));
const shots = new Shots(dir);
const jobs: CartJob[] = [];
const lookups: LookupJob[] = [];
let fail: Error | null = null;
const carts = {
  watches: new Watches(),
  build: async (job: CartJob) => {
    if (fail) throw fail;
    jobs.push(job);
    return { status: 'failed' } as never;
  },
  find: async (job: LookupJob) => {
    lookups.push(job);
    return { offers: [], note: null, loggedIn: false };
  },
};
const app = createApp({ config: keys, carts, vault, shots });
let base = '';
before(async () => {
  await new Promise<void>((done) => app.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});
after(() => void app.close());

const call = (method: string, path: string, key?: string, body?: unknown) =>
  fetch(base + path, {
    method,
    headers: key ? { authorization: `Bearer ${key}` } : {},
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
/** Exactly what autoworx-copilot's BuyerClient sends. */
const job = {
  companyId: 42,
  allowedDomain: 'xpel.com',
  task: '2 rolls',
  loginName: 'xpel.com',
  stopBefore: 'payment',
};
/** Exactly what its lookUp sends. */
const lookup = {
  companyId: 42,
  allowedDomain: 'xpel.com',
  query: 'Prime XR 36in',
  loginName: 'xpel.com',
};
const login = {
  companyId: 42,
  loginName: 'xpel.com',
  domain: 'xpel.com',
  username: 'shop@x.com',
  password: 'hunter2-secret',
};

test('each key opens its own door only', async () => {
  for (const key of [undefined, 'wrong', keys.BUYER_VAULT_KEY]) {
    assert.equal((await call('POST', '/carts', key, job)).status, 401);
    assert.equal((await call('POST', '/offers', key, lookup)).status, 401);
  }
  for (const key of [undefined, 'wrong', keys.BUYER_WORKER_KEY]) {
    assert.equal((await call('PUT', '/logins', key, login)).status, 401);
    assert.equal((await call('GET', '/logins?companyId=42', key)).status, 401);
  }
  assert.equal(jobs.length, 0);
  assert.equal((await call('GET', '/health')).status, 200);
});

test('takes the job the copilot sends, and refuses one that would not stop before payment', async () => {
  assert.equal((await call('POST', '/carts', keys.BUYER_WORKER_KEY, job)).status, 200);
  assert.equal(jobs[0]!.allowedDomain, 'xpel.com');
  assert.equal((await call('POST', '/offers', keys.BUYER_WORKER_KEY, lookup)).status, 200);
  assert.deepEqual(lookups, [lookup]);
  for (const bad of [
    { ...job, stopBefore: 'never' },
    { ...job, allowedDomain: 'localhost' },
    { ...job, companyId: '42' },
    { ...job, task: ' ' },
  ]) {
    assert.equal((await call('POST', '/carts', keys.BUYER_WORKER_KEY, bad)).status, 400);
  }
});

test('a job is watched with the worker key, by the person it is for', async () => {
  const id = 'a'.repeat(48);
  carts.watches.start({ id, viewer: '42:7' }).say('Opening xpel.com');
  const key = keys.BUYER_WORKER_KEY;
  const seen = await call('GET', `/watch/${id}?viewer=42:7&after=0`, key);
  assert.deepEqual(await seen.json(), {
    picture: null,
    frame: 0,
    hidden: false,
    steps: ['Opening xpel.com'],
    ended: false,
  });
  for (const [path, k, status] of [
    [`/watch/${id}?viewer=42:7`, undefined, 401],
    [`/watch/${id}?viewer=42:7`, keys.BUYER_VAULT_KEY, 401],
    [`/watch/${id}?viewer=42:8`, key, 404],
    [`/watch/${id}`, key, 404],
    [`/watch/${'b'.repeat(48)}?viewer=42:7`, key, 404],
  ] as const) {
    assert.equal((await call('GET', path, k)).status, status, path);
  }
  const watched = { ...lookup, watch: { id: 'guess', viewer: '42:7' } };
  assert.equal((await call('POST', '/offers', key, watched)).status, 400);
});

test('saves, lists and deletes a login without ever returning it', async () => {
  const key = keys.BUYER_VAULT_KEY;
  assert.equal((await call('PUT', '/logins', key, login)).status, 204);
  assert.equal((await vault.find(login))!.password, 'hunter2-secret');
  const listed = await (await call('GET', '/logins?companyId=42', key)).text();
  assert.equal(listed, '{"domains":["xpel.com"]}');
  const refused = await call('PUT', '/logins', key, { ...login, username: '' });
  assert.equal(await refused.text(), '{"error":"Invalid: username"}');
  assert.equal((await call('DELETE', '/logins', key, login)).status, 204);
  assert.equal(await vault.find(login), null);
});

test('serves a screenshot by its id only', async () => {
  const id = await shots.save(Buffer.from('png'));
  const res = await call('GET', `/shots/${id}.png`);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.equal((await call('GET', `/shots/${'0'.repeat(48)}.png`)).status, 404);
  assert.equal((await call('GET', '/shots/..%2Flogins.json')).status, 404);
  assert.equal(await shots.read(id, Date.now() + 25 * 3_600_000), null);
});

test('says whether to try again, and keeps an unexpected error to itself', async () => {
  const status = async (error: Error) => {
    fail = error;
    const res = await call('POST', '/carts', keys.BUYER_WORKER_KEY, job);
    return [res.status, await res.text()];
  };
  assert.equal((await status(new BusyError('Busy')))[0], 429);
  assert.equal((await status(new ShopError('That page did not load.')))[0], 502);
  const [code, text] = await status(new Error('secret detail'));
  assert.equal(code, 500);
  assert.doesNotMatch(String(text), /secret detail/);
});

test('refuses to start with a missing, weak or shared key', () => {
  const env = {
    ...keys,
    PUBLIC_URL: 'https://w.test/',
    VAULT_ENCRYPTION_KEY: 'ab'.repeat(32),
    ANTHROPIC_API_KEY: 'k',
  };
  assert.equal(loadConfig(env).PUBLIC_URL, 'https://w.test');
  assert.throws(
    () => loadConfig({ ...env, VAULT_ENCRYPTION_KEY: 'short' }),
    /VAULT_ENCRYPTION_KEY/,
  );
  assert.throws(
    () => loadConfig({ ...env, BUYER_VAULT_KEY: keys.BUYER_WORKER_KEY }),
    /must differ/,
  );
});
