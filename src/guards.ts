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

/** A checkout or payment page. `/checkout/cart` is a cart on some shops, so a cart is allowed. */
export function isCheckoutUrl(url: string): boolean {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return true;
  }
  const parts = words(path);
  if (parts.some((w) => w === 'cart' || w === 'basket')) return false;
  return parts.some((w) =>
    ['checkout', 'checkouts', 'onepage', 'payment', 'payments', 'pay', 'placeorder'].includes(w),
  );
}

const ORDER_CALL = new RegExp(
  [
    '(?<![a-z])(place|submit|complete|confirm|finali[sz]e)_?(the_?)?(order|purchase|payment|checkout)',
    '(?<![a-z])order_?(place|submit|confirm|complete)(?![a-z])',
    'checkout_?complete',
    'process_?payment',
    'submit_?for_?completion',
  ].join('|'),
  'i',
);

/** A request that would place an order or pay, however the page came to send it. */
export function placesOrder(method: string, url: string, body: string | null): boolean {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false;
  if (isCheckoutUrl(url)) return true;
  const path = decodeURIComponentSafe(new URL(url).pathname).replace(/[-/.]+/g, '_');
  if (ORDER_CALL.test(path)) return true;
  // GraphQL shops send every operation to one address, so the operation is in the body.
  return body !== null && ORDER_CALL.test(body.slice(0, 20_000));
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
