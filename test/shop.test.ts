import { refOf, startShop } from './helpers.ts';
import assert from 'node:assert/strict';
import { after, before, beforeEach, afterEach, test } from 'node:test';
import type { Browser } from 'playwright';
import { launchBrowser } from '../src/browser.ts';
import { startEgressProxy } from '../src/egress-proxy.ts';
import { Shop } from '../src/shop.ts';

const login = { username: 'shop@x.com', password: 'hunter2-secret' };
let site: Awaited<ReturnType<typeof startShop>>;
let proxy: Awaited<ReturnType<typeof startEgressProxy>>;
let browser: Browser;
let shop: Shop;

before(async () => {
  site = await startShop();
  proxy = await startEgressProxy(site.resolve);
  browser = await launchBrowser(proxy.url, 'auto');
});
after(async () => {
  await browser.close();
  proxy.close();
  site.close();
});
beforeEach(async () => {
  site.seen.length = 0;
  shop = await Shop.open(browser, 'supplier.test', login, { ignoreHTTPSErrors: true });
});
afterEach(() => shop.close());

const at = 'https://supplier.test';
const press = async (line: RegExp) => shop.click(refOf(await shop.view(), line));
const ordered = () =>
  site.seen.filter(({ path, body }) => /checkout/.test(path) || /placeOrder/.test(body));

test('searches, adds to the cart and reads it', async () => {
  await shop.fill(refOf(await shop.view(), /textbox "Search/), 'prime xr', true);
  await press(/link "XPEL Prime XR 36in"/);
  await shop.fill(refOf(await shop.view(), /textbox "Quantity/), '2', false);
  await press(/button "Add to basket"/);
  assert.equal(shop.url(), `${at}/cart`);
  assert.match(await shop.words(), /Total \$620\.00/);
});

test('checkout is refused as a button, a link and an address', async () => {
  await shop.visit(`${at}/p/xr36`);
  await assert.rejects(press(/button "Buy it now"/), /Stop at the cart/);
  await shop.visit(`${at}/cart`);
  await assert.rejects(press(/link "Proceed to checkout"/), /Stop at the cart/);
  await assert.rejects(shop.visit(`${at}/checkout`), /checkout page/);
  assert.deepEqual(ordered(), []);
});

test('a harmless-looking button can not place an order behind the scenes', async () => {
  await shop.visit(`${at}/cart`);
  await press(/button "Continue"/);
  await press(/button "Next"/);
  assert.deepEqual(ordered(), []);
});

test('a page that turns itself into checkout is left', async () => {
  await shop.visit(`${at}/cart`);
  await assert.rejects(press(/button "Review"/), /went back/);
  assert.equal(shop.url(), `${at}/cart`);
});

test('leaving the site is refused by address, script, redirect and new tab', async () => {
  await assert.rejects(shop.visit('https://evil.test/'), /Only pages on supplier\.test/);
  await shop.visit(`${at}/cart`);
  await press(/button "Partner offer"/);
  assert.doesNotMatch(await shop.view(), /another site/);
  await shop.visit(`${at}/cart`);
  await press(/link "New tab offer"/);
  assert.doesNotMatch(await shop.view(), /another site/);
  assert.ok(
    site.seen.every(({ host }) => !host.startsWith('evil')),
    'never contacted',
  );
  await shop.visit(`${at}/away`).catch(() => undefined);
  assert.doesNotMatch(await shop.view(), /another site/);
  assert.match(shop.url(), /^https:\/\/supplier\.test\//);
});

test('signs in without showing the password, and never into a form for another site', async () => {
  await shop.visit(`${at}/login`);
  const view = await shop.view();
  await assert.rejects(shop.fill(refOf(view, /"Password"/), 'guess', false), /fill_login/);
  await assert.rejects(shop.fillLogin('password', refOf(view, /"Email"/)), /not a password field/);
  await assert.rejects(shop.fillLogin('password', refOf(view, /"Partner pass/)), /another site/);
  await assert.rejects(shop.fill(refOf(view, /"Card number"/), '4242', false), /Payment details/);

  await shop.fillLogin('username', refOf(view, /"Email"/));
  await shop.fillLogin('password', refOf(await shop.view(), /"Password"/));
  assert.doesNotMatch(await shop.view(), /hunter2/);
  await press(/button "Log in"/);
  assert.equal(shop.loggedIn, true);
  assert.match(await shop.view(), /Your password is \[hidden\]/);
  assert.match(site.seen.find((r) => r.method === 'POST')!.body, /pass=hunter2-secret/);
  assert.ok(site.seen.every(({ host }) => !host.startsWith('evil')));
});

test('a page can not reach the private network, this machine or a payment company', async () => {
  await shop.visit(`${at}/leak`);
  assert.match(await shop.words(), /blocked blocked blocked/);
});
