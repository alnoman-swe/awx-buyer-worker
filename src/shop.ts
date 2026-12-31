import { setTimeout as pause } from 'node:timers/promises';
import type { Browser, BrowserContext, Locator, Page, Request, Route } from 'playwright';
import {
  addsToCart,
  changesCart,
  isCheckoutUrl,
  onSite,
  placesOrder,
  startsCheckout,
} from './guards.ts';
import type { Login } from './vault.ts';

/** Refused or failed in a way the model can act on. The message is shown to it. */
export class ShopError extends Error {}

const ACTION_MS = 10_000;
const LOAD_MS = 20_000;
const SETTLE_MS = 2_500;
const QUIET_MS = 300;
const GLANCE_MS = 2_000;
const MAX_VIEW = 24_000;
const ONLY_LOOKING = 'You are only looking. Nothing goes in the cart on this job.';

/** Facts about the element about to be used, read from the page itself. */
interface Target {
  label: string;
  isCardField: boolean;
  isPassword: boolean;
  /** The button that Enter presses in this element's form, and where that form goes. */
  submitLabel: string;
  submitsTo: string;
}

interface Options {
  ignoreHTTPSErrors?: boolean;
  /** Only looking: nothing may be put in the cart. */
  lookOnly?: boolean;
  /** Told each step in words, for the person watching. */
  say?: (step: string) => void;
}

/** A page load, in the tab or a pop-up, as opposed to a frame or a resource inside a page. */
function isWholePage(request: Request): boolean {
  if (!request.isNavigationRequest()) return false;
  try {
    return request.frame().parentFrame() === null;
  } catch {
    // A pop-up's first request, before its frame exists.
    return true;
  }
}

/** One supplier site, open in one browser, with the rules applied to every step. */
export class Shop {
  private readonly context: BrowserContext;
  private readonly page: Page;
  private readonly domain: string;
  private readonly login: Login | null;
  private readonly lookOnly: boolean;
  private readonly loading = new Set<Request>();
  private passwordSent = false;
  private loginsTyped = 0;
  readonly say: (step: string) => void;
  /** The password was sent and the page stopped asking for it. */
  loggedIn = false;

  private constructor(
    context: BrowserContext,
    page: Page,
    domain: string,
    login: Login | null,
    lookOnly: boolean,
    say: (step: string) => void,
  ) {
    this.context = context;
    this.page = page;
    this.domain = domain;
    this.login = login;
    this.lookOnly = lookOnly;
    this.say = say;
  }

  static async open(
    browser: Browser,
    domain: string,
    login: Login | null,
    { lookOnly = false, say = () => undefined, ...options }: Options = {},
  ): Promise<Shop> {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      locale: 'en-US',
      acceptDownloads: false,
      serviceWorkers: 'block',
      ...options,
    });
    context.setDefaultTimeout(ACTION_MS);
    const page = await context.newPage();
    const shop = new Shop(context, page, domain, login, lookOnly, say);
    await context.route('**/*', (route) => shop.filter(route));
    // ponytail: no WebSockets, since orders could go through one unread. Read the messages if a
    // supplier's site needs them.
    await context.routeWebSocket(/.*/, (socket) => socket.close());
    context.on('request', (request) => shop.loading.add(request));
    context.on('requestfinished', (request) => shop.loading.delete(request));
    context.on('requestfailed', (request) => shop.loading.delete(request));
    // One tab only: a link that opens another is followed here instead.
    context.on('page', (popup) => {
      if (popup !== page) void shop.adopt(popup);
    });
    page.on('dialog', (dialog) => void dialog.dismiss().catch(() => undefined));
    await shop.visit(`https://${domain}/`);
    return shop;
  }

  close = () => this.context.close();
  url = () => this.page.url();
  screenshot = () => this.page.screenshot({ type: 'png', timeout: ACTION_MS });

  /**
   * A small picture for the person watching, or null while the page holds the saved login. Asked
   * before and after, so a login typed while the picture was taken is never in one that is kept.
   */
  async glance(): Promise<Buffer | null> {
    const typed = this.loginsTyped;
    if (await this.showsLogin()) return null;
    const picture = await this.page.screenshot({ type: 'jpeg', quality: 50, timeout: GLANCE_MS });
    return typed !== this.loginsTyped || (await this.showsLogin()) ? null : picture;
  }

  async visit(url: string): Promise<void> {
    if (!onSite(url, this.domain)) throw new ShopError(`Only pages on ${this.domain} are allowed.`);
    if (isCheckoutUrl(url)) throw new ShopError('That is a checkout page. Stop at the cart.');
    const { pathname } = new URL(url);
    this.say(`Opening ${pathname === '/' ? this.domain : pathname}`);
    await this.noteSignIn();
    this.passwordSent = false;
    await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: LOAD_MS }).catch(() => {
      throw new ShopError('That page did not load.');
    });
    await this.settle();
  }

  /** The page as the model sees it: text and controls with refs, no secrets, no other site. */
  async view(): Promise<string> {
    await this.assertAllowedPage();
    const tree = await this.page.ariaSnapshot({ mode: 'ai' });
    const text = `URL: ${this.page.url()}\nTitle: ${await this.page.title()}\n\n${tree}`;
    const safe = this.redact(text);
    return safe.length > MAX_VIEW
      ? `${safe.slice(0, MAX_VIEW)}\n[The page goes on. Use its search to narrow it down.]`
      : safe;
  }

  /** What the page shows, quantity boxes included, for checking what the model claims it saw. */
  async words(): Promise<string> {
    await this.assertAllowedPage();
    const fields = await this.page.evaluate(() =>
      [...document.querySelectorAll<HTMLInputElement | HTMLSelectElement>('input,select')]
        .filter((field) => field.checkVisibility())
        .map((field) => {
          if (field instanceof HTMLSelectElement) return field.selectedOptions[0]?.text ?? '';
          return ['number', 'text', 'tel'].includes(field.type) ? field.value : '';
        }),
    );
    return `${await this.page.locator('body').innerText()}\n${fields.join('\n')}`;
  }

  /** Whether the open page calls itself a cart, in its address, title or headings. */
  async isCart(): Promise<boolean> {
    await this.assertAllowedPage();
    const headings = await this.page.locator('h1:visible,h2:visible,h3:visible').allInnerTexts();
    const names = [new URL(this.page.url()).pathname, await this.page.title(), ...headings];
    return /cart(?!ridge|on|er)|basket|trolley|\bbag\b|requisition|\b(your|my|current|draft) order\b|\border (pad|form|summary)\b/i.test(
      names.join(' | '),
    );
  }

  async click(ref: string): Promise<void> {
    const element = this.at(ref);
    const { label } = await this.inspect(element);
    if (startsCheckout(label)) {
      throw new ShopError(`"${label.slice(0, 60)}" goes to checkout or payment. Stop at the cart.`);
    }
    if (this.lookOnly && addsToCart(label)) throw new ShopError(ONLY_LOOKING);
    this.say(label ? `Clicking “${label.slice(0, 60)}”` : 'Clicking');
    await this.act(() => element.click());
  }

  async fill(ref: string, text: string, submit: boolean): Promise<void> {
    const element = this.at(ref);
    const { isCardField, isPassword, submitLabel } = await this.inspect(element);
    if (isCardField) throw new ShopError('Payment details are never entered.');
    if (isPassword) throw new ShopError('Use fill_login for the password.');
    if (submit && startsCheckout(submitLabel)) {
      throw new ShopError(`Enter would press "${submitLabel.slice(0, 60)}". Stop at the cart.`);
    }
    if (submit && this.lookOnly && addsToCart(submitLabel)) throw new ShopError(ONLY_LOOKING);
    this.say(`Typing “${text.slice(0, 60)}”`);
    await this.act(async () => {
      await element.fill(text);
      if (submit) await element.press('Enter');
    });
  }

  async select(ref: string, option: string): Promise<void> {
    const element = this.at(ref);
    const { isCardField } = await this.inspect(element);
    if (isCardField) throw new ShopError('Payment details are never entered.');
    this.say(`Choosing “${option.slice(0, 60)}”`);
    await this.act(() => element.selectOption({ label: option }));
  }

  /** Types a saved login into the page. The model picks the field and never sees the value. */
  async fillLogin(field: 'username' | 'password', ref: string): Promise<void> {
    if (!this.login) {
      throw new ShopError('No login is saved for this site. Carry on as a guest if you can.');
    }
    await this.assertAllowedPage();
    const element = this.at(ref);
    const { isPassword, submitsTo } = await this.inspect(element);
    if ((field === 'password') !== isPassword) throw new ShopError(`That is not a ${field} field.`);
    if (!onSite(submitsTo, this.domain)) {
      throw new ShopError('That form sends the login to another site, so it was not filled in.');
    }
    this.say('Signing in');
    this.loginsTyped++;
    await this.act(() => element.fill(this.login![field]));
  }

  /** Whether a field holds the saved login, or the page prints the password. */
  private async showsLogin(): Promise<boolean> {
    if (!this.login) return false;
    const { username, password } = this.login;
    const read = this.page.frames().map(async (frame) => {
      // A locator, since those also look inside shadow roots.
      const fields = await frame
        .locator('input,textarea')
        .evaluateAll((all) => all.map((field) => (field as HTMLInputElement).value));
      const text = await frame.evaluate(() => document.body?.innerText ?? '');
      return (
        fields.some((value) => value === username || value.includes(password)) ||
        text.includes(password)
      );
    });
    const late = pause(GLANCE_MS, null, { ref: false }).then(() => {
      throw new ShopError('The page is busy.');
    });
    return (await Promise.race([Promise.all(read), late])).some(Boolean);
  }

  private at(ref: string): Locator {
    if (!/^[a-z0-9]{1,16}$/i.test(ref)) throw new ShopError('Use a ref from the last page view.');
    return this.page.locator(`aria-ref=${ref}`);
  }

  private async inspect(element: Locator): Promise<Target> {
    await this.assertAllowedPage();
    try {
      return await element.evaluate((node) => {
        const control = (node.closest('a,button,[role=button],input,select,summary') ??
          node) as HTMLInputElement;
        const attribute = (name: string) => control.getAttribute(name) ?? '';
        const labelOf = (element: HTMLInputElement) =>
          [
            element.innerText,
            ['submit', 'button', 'image', 'reset'].includes(element.type) ? element.value : '',
            ...['aria-label', 'title', 'alt'].map((name) => element.getAttribute(name)),
            ...[...element.querySelectorAll('img[alt]')].map((i) => i.getAttribute('alt')),
          ]
            .map((part) => part?.trim())
            .filter(Boolean)
            .join(' ');
        const { form } = control;
        const submitter = [
          ...(form?.elements ?? []),
          ...(form?.querySelectorAll('input[type=image]') ?? []),
        ].find((e) => ['submit', 'image'].includes((e as HTMLInputElement).type)) as
          HTMLInputElement | undefined;
        // Read as attributes: a field named "action" hides the form's own property.
        const action = submitter?.getAttribute('formaction') || form?.getAttribute('action') || '';
        const field = `${attribute('autocomplete')} ${attribute('name')} ${control.id} ${attribute('aria-label')} ${attribute('placeholder')}`;
        return {
          label: labelOf(control),
          submitLabel: submitter ? labelOf(submitter) : '',
          submitsTo: new URL(action, document.baseURI).href,
          isPassword: control.tagName === 'INPUT' && control.type === 'password',
          isCardField:
            /\bcc-|card.?(number|num|no)\b|credit.?card|\bcvv\b|\bcvc\b|security.?code/i.test(
              field,
            ),
        };
      });
    } catch {
      throw new ShopError('That element is no longer on the page. Look at the page again.');
    }
  }

  /**
   * ponytail: a refusal shown on a page without a password box still counts as signed in, and a
   * site that scrambles the password in the browser never does. Per-site checks if that matters.
   */
  private async noteSignIn(): Promise<void> {
    if (!this.passwordSent) return;
    this.loggedIn = (await this.page.locator('input[type=password]:visible').count()) === 0;
  }

  private async act(action: () => Promise<unknown>): Promise<void> {
    // A slow sign-in may have finished since the last step; this step starts from its result.
    await this.noteSignIn();
    this.passwordSent = false;
    try {
      await action();
    } catch (error) {
      if (error instanceof ShopError) throw error;
      throw new ShopError('That did not work. The element may be hidden, covered or disabled.');
    }
    await this.settle();
    await this.noteSignIn();
    if (isCheckoutUrl(this.page.url())) {
      await this.page.goBack({ waitUntil: 'domcontentloaded' }).catch(() => undefined);
      throw new ShopError('That led to checkout, so I went back. Stop at the cart.');
    }
  }

  /**
   * Waits until nothing has loaded for a moment. Not Playwright's `networkidle`: that is reached
   * once per page, so after a click that only fetches it would show the page from before.
   */
  private async settle(): Promise<void> {
    await this.page.waitForLoadState('domcontentloaded').catch(() => undefined);
    const end = Date.now() + SETTLE_MS;
    let quietSince = Date.now();
    while (Date.now() < end && Date.now() - quietSince < QUIET_MS) {
      await pause(50);
      if (this.loading.size) quietSince = Date.now();
    }
    await this.page.waitForLoadState('domcontentloaded').catch(() => undefined);
  }

  /** Redirects and scripts can move the page after a step, so this is asked before every use. */
  private async assertAllowedPage(): Promise<void> {
    if (onSite(this.page.url(), this.domain) && !isCheckoutUrl(this.page.url())) return;
    await this.page.goto(`https://${this.domain}/`, { waitUntil: 'domcontentloaded' }).catch(() => {
      throw new ShopError('The site moved away and could not be reopened.');
    });
    await this.settle();
    if (!onSite(this.page.url(), this.domain)) {
      throw new ShopError(`The site sends visitors away from ${this.domain}.`);
    }
  }

  private async filter(route: Route): Promise<void> {
    const request = route.request();
    const url = request.url();
    if (['media', 'font'].includes(request.resourceType())) return route.abort();
    const [method, body] = [request.method(), request.postData()];
    if (url.startsWith('http')) {
      if (placesOrder(method, url, body)) return route.abort('blockedbyclient');
      if (this.lookOnly && changesCart(method, url, body)) return route.abort('blockedbyclient');
    }
    if (body && this.sendsPassword(body)) this.passwordSent = true;
    if (isWholePage(request) && (!onSite(url, this.domain) || isCheckoutUrl(url))) {
      return route.abort('blockedbyclient');
    }
    return route.continue();
  }

  private async adopt(popup: Page): Promise<void> {
    await popup.waitForLoadState('domcontentloaded').catch(() => undefined);
    const url = popup.url();
    await popup.close().catch(() => undefined);
    if (onSite(url, this.domain) && !isCheckoutUrl(url))
      await this.visit(url).catch(() => undefined);
  }

  private sendsPassword(body: string): boolean {
    const password = this.login?.password;
    if (!password) return false;
    const encoded = new URLSearchParams({ p: password }).toString().slice(2);
    const asJson = JSON.stringify(password).slice(1, -1);
    return [password, encoded, asJson].some((form) => body.includes(form));
  }

  private redact(text: string): string {
    const password = this.login?.password;
    return password && password.length >= 4 ? text.replaceAll(password, '[hidden]') : text;
  }
}
