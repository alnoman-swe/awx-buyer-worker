import type { Browser, BrowserContext, Locator, Page, Request, Route } from 'playwright';
import { isCheckoutUrl, onSite, placesOrder, startsCheckout } from './guards.ts';
import type { Login } from './vault.ts';

/** Refused or failed in a way the model can act on. The message is shown to it. */
export class ShopError extends Error {}

const ACTION_MS = 10_000;
const LOAD_MS = 20_000;
const SETTLE_MS = 2_500;
const MAX_VIEW = 24_000;

/** Facts about the element about to be used, read from the page itself. */
interface Target {
  label: string;
  type: string;
  isCardField: boolean;
  isPassword: boolean;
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
  loggedIn = false;

  private constructor(context: BrowserContext, page: Page, domain: string, login: Login | null) {
    this.context = context;
    this.page = page;
    this.domain = domain;
    this.login = login;
  }

  static async open(
    browser: Browser,
    domain: string,
    login: Login | null,
    options: { ignoreHTTPSErrors?: boolean } = {},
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
    const shop = new Shop(context, page, domain, login);
    await context.route('**/*', (route) => shop.filter(route));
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

  async visit(url: string): Promise<void> {
    if (!onSite(url, this.domain)) throw new ShopError(`Only pages on ${this.domain} are allowed.`);
    if (isCheckoutUrl(url)) throw new ShopError('That is a checkout page. Stop at the cart.');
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

  /** The visible words on the page, for checking what the model claims it saw. */
  async words(): Promise<string> {
    await this.assertAllowedPage();
    return this.page.locator('body').innerText();
  }

  async click(ref: string): Promise<void> {
    const element = this.at(ref);
    const { label } = await this.inspect(element);
    if (startsCheckout(label)) {
      throw new ShopError(`"${label.slice(0, 60)}" goes to checkout or payment. Stop at the cart.`);
    }
    await this.act(() => element.click());
  }

  async fill(ref: string, text: string, submit: boolean): Promise<void> {
    const element = this.at(ref);
    const { isCardField, isPassword } = await this.inspect(element);
    if (isCardField) throw new ShopError('Payment details are never entered.');
    if (isPassword) throw new ShopError('Use fill_login for the password.');
    await this.act(async () => {
      await element.fill(text);
      if (submit) await element.press('Enter');
    });
  }

  async select(ref: string, option: string): Promise<void> {
    await this.act(() => this.at(ref).selectOption({ label: option }));
  }

  /** Types a saved login into the page. The model picks the field and never sees the value. */
  async fillLogin(field: 'username' | 'password', ref: string): Promise<void> {
    if (!this.login) {
      throw new ShopError('No login is saved for this site. Carry on as a guest if you can.');
    }
    await this.assertAllowedPage();
    const element = this.at(ref);
    const { isPassword } = await this.inspect(element);
    if ((field === 'password') !== isPassword) throw new ShopError(`That is not a ${field} field.`);
    if (!(await this.postsToSite(element))) {
      throw new ShopError('That form sends the login to another site, so it was not filled in.');
    }
    await this.act(() => element.fill(this.login![field]));
    if (field === 'password') this.loggedIn = true;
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
        const alts = [...control.querySelectorAll('img[alt]')].map((i) => i.getAttribute('alt'));
        const isButton = ['submit', 'button', 'image', 'reset'].includes(control.type);
        const field = `${attribute('autocomplete')} ${attribute('name')} ${control.id} ${attribute('aria-label')} ${attribute('placeholder')}`;
        const first = [
          control.innerText,
          isButton ? control.value : '',
          attribute('aria-label'),
          attribute('title'),
          attribute('alt'),
          ...alts,
        ];
        return {
          label: first
            .map((part) => part?.trim())
            .filter(Boolean)
            .join(' '),
          type: control.type ?? '',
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

  private postsToSite(element: Locator): Promise<boolean> {
    return element
      .evaluate((node) => (node as HTMLInputElement).form?.action || location.href)
      .then((action) => onSite(action, this.domain));
  }

  private async act(action: () => Promise<unknown>): Promise<void> {
    try {
      await action();
    } catch (error) {
      if (error instanceof ShopError) throw error;
      throw new ShopError('That did not work. The element may be hidden, covered or disabled.');
    }
    await this.settle();
    if (isCheckoutUrl(this.page.url())) {
      await this.page.goBack({ waitUntil: 'domcontentloaded' }).catch(() => undefined);
      throw new ShopError('That led to checkout, so I went back. Stop at the cart.');
    }
  }

  private async settle(): Promise<void> {
    await this.page.waitForLoadState('domcontentloaded').catch(() => undefined);
    await this.page.waitForLoadState('networkidle', { timeout: SETTLE_MS }).catch(() => undefined);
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
    if (url.startsWith('http') && placesOrder(request.method(), url, request.postData())) {
      return route.abort('blockedbyclient');
    }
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

  private redact(text: string): string {
    const password = this.login?.password;
    return password && password.length >= 4 ? text.replaceAll(password, '[hidden]') : text;
  }
}
