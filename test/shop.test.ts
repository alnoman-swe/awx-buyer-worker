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
  site.seen.filter(
    ({ method, path, body }) =>
      /checkout|order\/submit|api\/po/.test(path) ||
      /placeOrder/.test(body) ||
      method === 'WEBSOCKET',
  );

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
  await press(/button "Refresh"/);
  await press(/button "Save"/);
  await press(/button "Live"/);
  await new Promise((done) => setTimeout(done, 500));
  assert.deepEqual(ordered(), []);
});

test('a click that only fetches is waited for, so the page shown is never an old one', async () => {
  await shop.visit(`${at}/quick-order`);
  await press(/button "Load"/);
  assert.match(await shop.view(), /Added to your cart/);
});

test('Enter can not press an order button', async () => {
  await shop.visit(`${at}/cart`);
  const po = refOf(await shop.view(), /textbox "PO number"/);
  await assert.rejects(shop.fill(po, '1', true), /Place order/);
  await shop.fill(po, '1', false);
  assert.deepEqual(ordered(), []);
});

test('a sign-in the site refused does not count as signed in', async () => {
  const wrong = { username: 'shop@x.com', password: 'old-password' };
  const other = await Shop.open(browser, 'supplier.test', wrong, { ignoreHTTPSErrors: true });
  await other.visit(`${at}/login`);
  await other.fillLogin('password', refOf(await other.view(), /textbox "Password"/));
  assert.equal(other.loggedIn, false, 'typing it is not signing in');
  await other.click(refOf(await other.view(), /button "Log in"/));
  await other.visit(`${at}/cart`);
  assert.equal(other.loggedIn, false);
  await other.close();
});

test('looking around never changes the cart', async () => {
  const options = { ignoreHTTPSErrors: true, lookOnly: true };
  const look = await Shop.open(browser, 'supplier.test', null, options);
  await look.visit(`${at}/p/xr36`);
  await assert.rejects(
    look.click(refOf(await look.view(), /button "Add to basket"/)),
    /only looking/,
  );
  await assert.rejects(
    look.fill(refOf(await look.view(), /textbox "Quantity/), '3', true),
    /only looking/,
  );
  await look.click(refOf(await look.view(), /button "Choose"/));
  assert.ok(!site.seen.some(({ path }) => path === '/basket/add'));
  await look.close();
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

test('the person watching never gets a picture with the login in it', async () => {
  const isJpeg = (picture: Buffer | null) => picture?.subarray(0, 2).toString('hex') === 'ffd8';
  await shop.visit(`${at}/login`);
  assert.ok(isJpeg(await shop.glance()), 'an empty form is fine');
  const email = refOf(await shop.view(), /textbox "Email"/);
  await shop.fillLogin('username', email);
  assert.equal(await shop.glance(), null);
  const [leaving] = await Promise.all([shop.glance(), shop.fill(email, '', false)]);
  assert.equal(leaving, null, 'still filled in when the picture was asked for');

  await shop.visit(`${at}/login`);
  const ref = refOf(await shop.view(), /textbox "Password"/);
  const [during] = await Promise.all([shop.glance(), shop.fillLogin('password', ref)]);
  assert.equal(during, null, 'typed while the picture was being taken');
  assert.equal(await shop.glance(), null);

  await press(/button "Log in"/);
  assert.equal(await shop.glance(), null, 'the account page prints the password');
  await shop.visit(`${at}/cart`);
  assert.ok(isJpeg(await shop.glance()));
});
