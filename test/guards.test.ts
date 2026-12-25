import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isPublicAddress } from '../src/egress-proxy.ts';
import {
  cleanDomain,
  isCheckoutUrl,
  isPaymentHost,
  onSite,
  placesOrder,
  startsCheckout,
} from '../src/guards.ts';

test('buttons that check out or pay are refused; ordinary ones are not', () => {
  for (const label of [
    'Place order',
    'Place Your Order',
    'PAY NOW',
    'Pay $620.00',
    'Submit my order',
    'Complete Purchase',
    'Proceed to Checkout',
    'Check out',
    'Buy it now',
    'Buy Now',
    'Order now',
    'PayPal',
    'Buy with Prime',
    'Confirm\n order',
  ]) {
    assert.equal(startsCheckout(label), true, label);
  }
  for (const label of [
    'Add to cart',
    'Add to order',
    'View cart',
    'Update cart',
    'Search',
    'Order history',
    'Purchase orders',
    'Payment terms',
    'Log in',
    'Continue shopping',
    'Paint protection film',
  ]) {
    assert.equal(startsCheckout(label), false, label);
  }
});

test('checkout pages are recognised, and carts are not mistaken for them', () => {
  for (const path of ['/checkout', '/checkouts/abc', '/checkout/onepage/', '/payment', '/pay/12']) {
    assert.equal(isCheckoutUrl(`https://s.com${path}`), true, path);
  }
  for (const path of ['/', '/cart', '/checkout/cart/', '/basket', '/p/paint', '/search?q=pay']) {
    assert.equal(isCheckoutUrl(`https://s.com${path}`), false, path);
  }
});

test('a request that would order or pay is refused, by address or by body', () => {
  const post = (path: string, body: string | null = null) =>
    placesOrder('POST', `https://s.com${path}`, body);
  assert.equal(post('/checkout/place-order'), true);
  assert.equal(post('/api/orders/submitOrder'), true);
  assert.equal(post('/graphql', '{"query":"mutation { placeOrder(input:{}) { id } }"}'), true);
  assert.equal(post('/graphql', '{"operationName":"SubmitForCompletion"}'), true);
  assert.equal(post('/orders/submit'), false, 'plural is a list, not one order');
  assert.equal(post('/order/submit'), true);
  assert.equal(post('/cart/add', 'sku=1&qty=2'), false);
  assert.equal(post('/checkout/cart/add/product/9'), false);
  assert.equal(post('/graphql', '{"query":"mutation { cartLinesAdd { id } }"}'), false);
  assert.equal(placesOrder('GET', 'https://s.com/search?q=place+order', null), false);
});

test('only https on the approved site counts as on site', () => {
  assert.equal(onSite('https://xpel.com/a', 'xpel.com'), true);
  assert.equal(onSite('https://shop.xpel.com/', 'xpel.com'), true);
  for (const url of [
    'http://xpel.com/',
    'https://evilxpel.com/',
    'https://xpel.com.evil.com/',
    'https://xpel.com@evil.com/',
    'https://xpel.com:8443/',
    'javascript:alert(1)',
    'about:blank',
  ]) {
    assert.equal(onSite(url, 'xpel.com'), false, url);
  }
});

test('domains and payment hosts', () => {
  assert.equal(cleanDomain('WWW.Xpel.com'), 'xpel.com');
  for (const bad of ['localhost', '10.0.0.5', 'x.internal', 'https://x.com', 'a.b/c', 'x.com:80']) {
    assert.equal(cleanDomain(bad), null, bad);
  }
  assert.equal(isPaymentHost('js.stripe.com'), true);
  assert.equal(isPaymentHost('notstripe.com'), false);
});

test('private and wrapped addresses are not public', () => {
  for (const ip of ['8.8.8.8', '2606:4700::1111']) assert.equal(isPublicAddress(ip), true, ip);
  for (const ip of [
    '127.0.0.1',
    '10.1.2.3',
    '172.20.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '255.255.255.255',
    '::1',
    '::',
    'fd12:3456::1',
    'fe80::1',
    '::ffff:10.0.0.1',
    '64:ff9b::a00:1',
    '2002:a00:1::',
    '2001:0:1::',
    'nonsense',
  ]) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
});
