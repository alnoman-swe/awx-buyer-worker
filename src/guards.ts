/** What the worker must never do, whatever a page or the model says. Checked in code. */

/** A lower-case public host name, or null. The same rule as the copilot's supplier allowlist. */
export function cleanDomain(input: string): string | null {
  const host = input
    .trim()
    .toLowerCase()
    .replace(/^www\./, '');
  const labels = /^(?=.{4,200}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/;
  if (!labels.test(host) || /\.(local|internal|localhost)$/.test(host)) return null;
  return host;
}

/** On the approved site or one of its subdomains, over https. */
export function onSite(url: string, domain: string): boolean {
  try {
    const { protocol, hostname, port } = new URL(url);
    if (protocol !== 'https:' || port !== '') return false;
    return hostname === domain || hostname.endsWith(`.${domain}`);
  } catch {
    return false;
  }
}

const ORDER_WORDS = [
  /\bpay\b/,
  /\b(place|submit|send|complete|confirm|finali[sz]e)\b.{0,12}\b(order|purchase|payment|checkout)\b/,
  /\b(buy|order|purchase) (it )?now\b/,
  /\bbuy with\b/,
  /\b(one|1)[- ]click\b/,
  /\bcheck ?out\b/,
  /\bproceed to (payment|pay)\b/,
  /\b(paypal|venmo|klarna|afterpay|affirm)\b/,
  /^(purchase|buy|order)$/,
];

/** A button or link that starts checkout or pays. The person does that themselves. */
export function startsCheckout(label: string): boolean {
  const text = label.toLowerCase().replace(/\s+/g, ' ').trim();
  return ORDER_WORDS.some((pattern) => pattern.test(text));
}

const words = (path: string) =>
  decodeURIComponentSafe(path)
    .toLowerCase()
    .split(/[/._-]+/);

function decodeURIComponentSafe(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

const CART_WORDS = ['cart', 'carts', 'basket', 'baskets', 'trolley'];
const CHECKOUT_WORDS = [
  'checkout',
  'checkouts',
  'onepage',
  'payment',
  'payments',
  'pay',
  'placeorder',
];

/** A checkout or payment page. `/checkout/cart` is a cart on some shops; `/cart/checkout` is not. */
export function isCheckoutUrl(url: string): boolean {
  let parts: string[];
  try {
    const { pathname, searchParams } = new URL(url);
    // WooCommerce and OpenCart name the page in the query instead of the path.
    const named = searchParams.get('wc-ajax') ?? searchParams.get('route') ?? '';
    parts = words(`${pathname}/${named}`);
  } catch {
    return true;
  }
  const last = (names: string[]) => parts.findLastIndex((w) => names.includes(w));
  return last(CHECKOUT_WORDS) > last(CART_WORDS);
}

const ORDER_CALL = new RegExp(
  [
    '(?<![a-z])(place|submit|complete|confirm|finali[sz]e)[_-]?(the[_-]?)?(order|purchase|payment|checkout)',
    '(?<![a-z])order[_-]?(place|submit|confirm|complete)(?![a-z])',
    'checkout[_-]?complete',
    'process[_-]?payment',
    'submit[_-]?for[_-]?completion',
  ].join('|'),
  'i',
);

const isRead = (method: string) => ['GET', 'HEAD', 'OPTIONS'].includes(method);
const isAsset = (url: URL) =>
  /\.(m?js|css|png|jpe?g|gif|svg|webp|avif|ico|map)$/i.test(url.pathname);
/** GraphQL shops send every operation to one address, so the operation is in the body. */
const calls = (pattern: RegExp, { pathname, search }: URL, body: string | null) =>
  pattern.test(decodeURIComponentSafe(pathname).replace(/[-/.]+/g, '_')) ||
  pattern.test(search) ||
  (body !== null && pattern.test(body));

/** A request that would place an order or pay, however the page came to send it. */
export function placesOrder(method: string, url: string, body: string | null): boolean {
  const target = new URL(url);
  if (isRead(method) && isAsset(target)) return false;
  if (!isRead(method) && isCheckoutUrl(url)) return true;
  return calls(ORDER_CALL, target, body);
}

const CART_CALL =
  /add[_-]?(\w{1,12}[_-]?)?to[_-]?(cart|basket|bag|trolley)|(cart|basket|bag|trolley)([_-]?(lines?|items?|php\?action=))?[_-]?(add|update|change|remove|delete|clear)/i;

/** A button that puts something in the cart: off limits while only looking. */
export const addsToCart = (label: string): boolean =>
  /\b(add|put)\b.{0,30}\b(cart|basket|bag|trolley|order|quote|list)\b|^add$/i.test(
    label.replace(/\s+/g, ' ').trim(),
  );

/** A request that would change the cart: off limits while only looking. */
export function changesCart(method: string, url: string, body: string | null): boolean {
  const target = new URL(url);
  if (isRead(method)) return !isAsset(target) && calls(CART_CALL, target, body);
  if (words(target.pathname).some((w) => CART_WORDS.includes(w))) return true;
  return calls(CART_CALL, target, body);
}

/** Payment companies. The proxy refuses them, so a card can't be charged from this browser. */
const PAYMENT_HOSTS = [
  'stripe.com',
  'stripe.network',
  'paypal.com',
  'braintreegateway.com',
  'braintree-api.com',
  'adyen.com',
  'adyenpayments.com',
  'authorize.net',
  'squareup.com',
  'squarecdn.com',
  'worldpay.com',
  'checkout.com',
  'cybersource.com',
  'cardinalcommerce.com',
  'klarna.com',
  'affirm.com',
  'afterpay.com',
  'pay.google.com',
  'apple-pay-gateway.apple.com',
  'payments.amazon.com',
  'bluesnap.com',
  'payeezy.com',
  'paya.com',
  'cardconnect.com',
];

export const isPaymentHost = (host: string): boolean =>
  PAYMENT_HOSTS.some((name) => host === name || host.endsWith(`.${name}`));
