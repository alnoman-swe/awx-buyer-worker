import { refOf, startShop, tempDir } from './helpers.ts';
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { BusyError, Carts, type CartJob } from '../src/carts.ts';
import { Shots } from '../src/shots.ts';
import { Vault } from '../src/vault.ts';

type Call = { name: string; input: Record<string, unknown> };
type Move = Call | ((view: string) => Call);

let site: Awaited<ReturnType<typeof startShop>>;
before(async () => void (site = await startShop()));
after(() => site.close());
beforeEach(() => void (site.seen.length = 0));

const config = {
  BUYER_MODEL: 'test-model',
  CARTS_PER_COMPANY_PER_HOUR: 2,
  CART_TIMEOUT_SECONDS: 60,
  LOOKUPS_PER_COMPANY_PER_HOUR: 2,
  LOOKUP_TIMEOUT_SECONDS: 60,
  CHROMIUM_SANDBOX: 'auto',
  MAX_PARALLEL_CARTS: 2,
  PUBLIC_URL: 'https://worker.test',
} as const;
const job: CartJob = { companyId: 42, allowedDomain: 'supplier.test', task: '2 rolls Prime XR' };

/** Plays the model's part: one tool call per turn, chosen from the page it was last shown. */
function scripted(moves: Move[]) {
  const requests: { messages: { role: string; content: unknown }[] }[] = [];
  const shown: string[] = [];
  const create = async (body: (typeof requests)[number]) => {
    requests.push(structuredClone(body));
    const last = body.messages.at(-1)!.content;
    const view =
      typeof last === 'string' ? last : String((last as { content: string }[])[0]!.content);
    shown.push(view);
    const move = moves[requests.length - 1];
    if (!move) return { stop_reason: 'end_turn', content: [] };
    const call = typeof move === 'function' ? move(view) : move;
    return {
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: `t${requests.length}`, ...call }],
    };
  };
  return { client: { beta: { messages: { create } } } as never, requests, shown };
}

function build(moves: Move[], overrides: Partial<Record<keyof typeof config, unknown>> = {}) {
  const dir = tempDir();
  const model = scripted(moves);
  const vault = new Vault(dir, 'ab'.repeat(32));
  const shots = new Shots(dir);
  const network = { resolve: site.resolve, ignoreHTTPSErrors: true };
  const settings = { ...config, ...overrides } as typeof config;
  return {
    carts: new Carts(settings, model.client, vault, shots, network),
    vault,
    shots,
    ...model,
  };
}

const open = (path: string): Call => ({
  name: 'open',
  input: { url: `https://supplier.test${path}` },
});
const click = (line: RegExp) => (view: string) => ({
  name: 'click',
  input: { ref: refOf(view, line) },
});
const finish = (input: object = {}): Call => ({
  name: 'finish',
  input: {
    status: 'ready_for_payment',
    items: [{ name: 'XPEL Prime XR 36in', quantity: 2, price: 310 }],
    total: 620,
    currency: 'USD',
    note: null,
    ...input,
  },
});
const addTwo: Move[] = [
  open('/p/xr36'),
  (view) => ({
    name: 'type',
    input: { ref: refOf(view, /textbox "Quantity/), text: '2', submit: false },
  }),
  click(/button "Add to basket"/),
];

test('fills a cart, signed in, and returns what the page shows', async () => {
  const { carts, vault, shots, requests } = build([
    open('/login'),
    (view) => ({
      name: 'fill_login',
      input: { field: 'password', ref: refOf(view, /textbox "Password"/) },
    }),
    click(/button "Log in"/),
    ...addTwo,
    finish(),
  ]);
  const ref = { companyId: 42, loginName: 'supplier.test', domain: 'supplier.test' };
  await vault.save(ref, { username: 'shop@x.com', password: 'hunter2-secret' });

  const cart = await carts.build({ ...job, loginName: 'supplier.test' });
  assert.deepEqual(
    { ...cart, screenshotUrl: null },
    {
      status: 'ready_for_payment',
      items: [{ name: 'XPEL Prime XR 36in', quantity: 2, price: 310 }],
      total: 620,
      currency: 'USD',
      note: null,
      cartUrl: 'https://supplier.test/cart',
      screenshotUrl: null,
      loggedIn: true,
    },
  );
  const id = /^https:\/\/worker\.test\/shots\/([0-9a-f]{48})\.png$/.exec(cart.screenshotUrl!)![1]!;
  assert.equal((await shots.read(id))!.subarray(1, 4).toString(), 'PNG');
  assert.doesNotMatch(JSON.stringify(requests), /hunter2/, 'the model never sees the password');
  assert.ok(!site.seen.some(({ path }) => path.startsWith('/checkout')));
});

test('a made-up total or item is sent back, and refusals reach the model', async () => {
  const { carts, shown } = build([
    ...addTwo,
    click(/link "Proceed to checkout"/),
    finish({ total: 500 }),
    finish({ items: [{ name: 'XPEL Ultimate Plus', quantity: 2, price: 310 }] }),
    finish({ items: [{ name: 'XPEL Prime XR 36in', quantity: 99, price: 310 }] }),
    finish({ items: [{ name: 'XPEL Prime XR 36in', quantity: 2, price: 1.23 }] }),
    finish({ total: null }),
    open('/p/xr36'),
    finish({ total: null }),
    open('/cart'),
    finish(),
  ]);
  const cart = await carts.build(job);
  assert.equal(cart.total, 620);
  assert.equal(cart.loggedIn, false);
  assert.match(shown[4]!, /goes to checkout or payment/);
  assert.match(shown[5]!, /does not show a total of 500/);
  assert.match(shown[6]!, /does not show "XPEL Ultimate Plus"/);
  assert.match(shown[7]!, /quantity of 99/);
  assert.match(shown[8]!, /price of 1\.23/);
  assert.match(shown[9]!, /shows a total/);
  assert.match(shown[11]!, /not the cart page/);
});

test('a model that stops early, or never finishes in time, gives a failed cart', async () => {
  assert.deepEqual(
    { ...(await build([open('/cart')]).carts.build(job)), screenshotUrl: null },
    {
      status: 'failed',
      items: [],
      total: null,
      currency: null,
      note: 'Otto stopped before the job was finished.',
      cartUrl: null,
      screenshotUrl: null,
      loggedIn: false,
    },
  );
  const endless = Array.from({ length: 40 }, () => open('/cart'));
  const late = await build(endless, { CART_TIMEOUT_SECONDS: 4 }).carts.build(job);
  assert.equal(late.note, 'The site took too long.');
});

test('limits carts per company and at the same time', async () => {
  const one = build([finish({ status: 'failed', note: 'x' })], { MAX_PARALLEL_CARTS: 1 }).carts;
  const first = one.build(job);
  await assert.rejects(one.build(job), BusyError);
  assert.equal((await first).status, 'failed');

  const hourly = build([], { CARTS_PER_COMPANY_PER_HOUR: 1 }).carts;
  await hourly.build(job);
  await assert.rejects(hourly.build(job), /hourly limit/);
});

const offer = (input: object = {}): Call => ({
  name: 'save_offer',
  input: {
    name: 'XPEL Prime XR 36in',
    price: 310,
    currency: 'USD',
    partNumber: 'XR-36',
    stock: 'unknown',
    details: null,
    ...input,
  },
});
const search = { companyId: 42, allowedDomain: 'supplier.test', query: 'Prime XR 36in' };

test('looks a product up: only what the page shows, linked to that page, cart untouched', async () => {
  const { carts, shown } = build([
    open('/p/xr36'),
    offer({ price: 1 }),
    offer({ partNumber: 'FAKE-1' }),
    offer(),
    offer(),
    { name: 'done', input: { note: null } },
  ]);
  assert.deepEqual(await carts.find(search), {
    offers: [
      {
        name: 'XPEL Prime XR 36in',
        price: 310,
        currency: 'USD',
        partNumber: 'XR-36',
        stock: 'unknown',
        details: null,
        url: 'https://supplier.test/p/xr36',
      },
    ],
    note: null,
    loggedIn: false,
  });
  assert.match(shown[2]!, /price of 1\b/);
  assert.match(shown[3]!, /FAKE-1/);
  assert.ok(site.seen.every(({ method }) => method === 'GET'));
});

test('a lookup that runs out of time keeps what it found, and has its own hourly limit', async () => {
  const endless = [open('/p/xr36'), offer(), ...Array.from({ length: 38 }, () => open('/cart'))];
  const { carts } = build(endless, { LOOKUP_TIMEOUT_SECONDS: 5, LOOKUPS_PER_COMPANY_PER_HOUR: 1 });
  const found = await carts.find(search);
  assert.equal(found.offers.length, 1);
  assert.match(found.note!, /time/);
  await assert.rejects(carts.find(search), /hourly limit/);
});

test('a job can be watched while it runs, by the one person it is for', async () => {
  const { carts, vault } = build([
    open('/login'),
    (view) => ({
      name: 'fill_login',
      input: { field: 'password', ref: refOf(view, /textbox "Password"/) },
    }),
    click(/button "Log in"/),
    ...addTwo,
    finish(),
  ]);
  const ref = { companyId: 42, loginName: 'supplier.test', domain: 'supplier.test' };
  await vault.save(ref, { username: 'shop@x.com', password: 'hunter2-secret' });
  const watch = { id: 'c'.repeat(48), viewer: '42:7' };
  const cart = carts.build({ ...job, loginName: 'supplier.test', watch });

  const views = [];
  let frame = 0;
  for (;;) {
    const view = (await carts.watches.view(watch.id, '42:7', frame))!;
    views.push(view);
    frame = view.frame;
    if (view.ended) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal((await cart).status, 'ready_for_payment');
  assert.equal(await carts.watches.view(watch.id, '42:8', 0), null);

  const pictures = views.filter(({ picture }) => picture);
  assert.ok(pictures.length >= 2, `${pictures.length} pictures`);
  assert.ok(views.some(({ hidden }) => hidden));
  assert.ok(views.every(({ hidden, picture }) => !hidden || picture === null));
  const { steps } = views.at(-1)!;
  assert.deepEqual(steps, [
    'Opening supplier.test',
    'Opening /login',
    'Signing in',
    'Clicking “Log in”',
    'Opening /p/xr36',
    'Typing “2”',
    'Clicking “Add to basket”',
    'Checking the cart',
  ]);
  assert.doesNotMatch(JSON.stringify(views.map((v) => v.steps)), /hunter2|shop@x/);
});
