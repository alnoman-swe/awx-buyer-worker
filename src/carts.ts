import type Anthropic from '@anthropic-ai/sdk';
import type { Browser } from 'playwright';
import { failed, fillCart, findOffers, type FoundCart, type Offer } from './agent.ts';
import { launchBrowser } from './browser.ts';
import type { Config } from './config.ts';
import { startEgressProxy, type Resolve } from './egress-proxy.ts';
import { log } from './log.ts';
import { Shop } from './shop.ts';
import type { Shots } from './shots.ts';
import type { Vault } from './vault.ts';
import { Watches, type WatchRequest } from './watch.ts';

const HOUR_MS = 60 * 60 * 1000;

export interface CartJob {
  companyId: number;
  allowedDomain: string;
  task: string;
  loginName?: string | undefined;
  watch?: WatchRequest | undefined;
}

export interface LookupJob {
  companyId: number;
  allowedDomain: string;
  query: string;
  loginName?: string | undefined;
  watch?: WatchRequest | undefined;
}

export interface LookupReply {
  offers: Offer[];
  note: string | null;
  /** False means the prices are the ones any visitor sees. */
  loggedIn: boolean;
}

export interface CartReply extends FoundCart {
  cartUrl: string | null;
  screenshotUrl: string | null;
  /** False means a guest cart, which exists only in the browser that filled it. */
  loggedIn: boolean;
}

type CartConfig = Pick<
  Config,
  | 'BUYER_MODEL'
  | 'CARTS_PER_COMPANY_PER_HOUR'
  | 'CART_TIMEOUT_SECONDS'
  | 'CHROMIUM_SANDBOX'
  | 'LOOKUPS_PER_COMPANY_PER_HOUR'
  | 'LOOKUP_TIMEOUT_SECONDS'
  | 'MAX_PARALLEL_CARTS'
  | 'PUBLIC_URL'
>;

/** Tests point the proxy at a local shop; production leaves both unset. */
type Network = { resolve?: Resolve; ignoreHTTPSErrors?: boolean };

export class BusyError extends Error {}

/** Runs cart and lookup jobs: a few at a time, a limited number per company, each in its own browser. */
export class Carts {
  readonly watches = new Watches();
  private running = 0;
  private readonly recent = new Map<string, number[]>();
  private readonly config: CartConfig;
  private readonly client: Pick<Anthropic, 'beta'>;
  private readonly vault: Vault;
  private readonly shots: Shots;
  private readonly network: Network;

  constructor(
    config: CartConfig,
    client: Pick<Anthropic, 'beta'>,
    vault: Vault,
    shots: Shots,
    network: Network = {},
  ) {
    this.config = config;
    this.client = client;
    this.vault = vault;
    this.shots = shots;
    this.network = network;
  }

  async build(job: CartJob): Promise<CartReply> {
    const { CARTS_PER_COMPANY_PER_HOUR, CART_TIMEOUT_SECONDS, BUYER_MODEL } = this.config;
    this.admit(`cart ${job.companyId}`, CARTS_PER_COMPANY_PER_HOUR);
    const late = { ...failed('The site took too long.'), ...NO_CART };
    return this.visit('cart', job, CART_TIMEOUT_SECONDS, late, false, async (shop, signal) => {
      const cart = await fillCart(this.client, BUYER_MODEL, shop, job.task, signal);
      const png = await shop.screenshot().catch(() => null);
      return {
        ...cart,
        cartUrl: cart.status === 'ready_for_payment' ? shop.url() : null,
        screenshotUrl: png
          ? `${this.config.PUBLIC_URL}/shots/${await this.shots.save(png)}.png`
          : null,
        loggedIn: shop.loggedIn,
      };
    });
  }

  /** Looks a product up on one site. The cart is left alone. */
  async find(job: LookupJob): Promise<LookupReply> {
    const { LOOKUPS_PER_COMPANY_PER_HOUR, LOOKUP_TIMEOUT_SECONDS, BUYER_MODEL } = this.config;
    this.admit(`lookup ${job.companyId}`, LOOKUPS_PER_COMPANY_PER_HOUR);
    // Filled in as the search goes, so running out of time keeps what was found.
    const reply: LookupReply = { offers: [], note: 'The site ran out of time.', loggedIn: false };
    return this.visit('lookup', job, LOOKUP_TIMEOUT_SECONDS, reply, true, async (shop, signal) => {
      const save = (offer: Offer) => {
        reply.offers.push(offer);
        reply.loggedIn = shop.loggedIn;
      };
      const note = await findOffers(this.client, BUYER_MODEL, shop, job.query, signal, save);
      return { ...reply, note };
    });
  }

  private admit(key: string, perHour: number): void {
    if (this.running >= this.config.MAX_PARALLEL_CARTS)
      throw new BusyError('Busy. Try again soon.');
    const since = Date.now() - HOUR_MS;
    const recent = (this.recent.get(key) ?? []).filter((at) => at > since);
    if (recent.length >= perHour) throw new BusyError('This company reached its hourly limit.');
    this.recent.set(key, [...recent, Date.now()]);
  }

  /** Opens the site in its own browser behind its own proxy, and gives `late` when time is up. */
  private async visit<T extends { loggedIn: boolean }>(
    event: 'cart' | 'lookup',
    job: Pick<CartJob, 'companyId' | 'allowedDomain' | 'loginName' | 'watch'>,
    seconds: number,
    late: T,
    lookOnly: boolean,
    work: (shop: Shop, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    this.running++;
    const started = Date.now();
    const { companyId, allowedDomain: domain, loginName } = job;
    const watch = job.watch && this.watches.start(job.watch);
    try {
      const login = loginName ? await this.vault.find({ companyId, loginName, domain }) : null;
      const signal = AbortSignal.timeout(seconds * 1000);
      const reply = await this.browse(signal, late, async (browser) => {
        const { ignoreHTTPSErrors = false } = this.network;
        const options = { ignoreHTTPSErrors, lookOnly, ...(watch ? { say: watch.say } : {}) };
        const shop = await Shop.open(browser, domain, login, options);
        watch?.show(shop);
        const done = await work(shop, signal);
        await watch?.last();
        return done;
      });
      const { loggedIn } = reply;
      log(event, { companyId, domain, loggedIn, late: reply === late, ms: Date.now() - started });
      return reply;
    } finally {
      if (job.watch) this.watches.end(job.watch.id);
      this.running--;
    }
  }

  private async browse<T>(
    signal: AbortSignal,
    late: T,
    work: (browser: Browser) => Promise<T>,
  ): Promise<T> {
    const proxy = await startEgressProxy(this.network.resolve);
    const browser = await launchBrowser(proxy.url, this.config.CHROMIUM_SANDBOX).catch((error) => {
      proxy.close();
      throw error;
    });
    // Closing the browser also ends whatever step it is waiting on.
    const stop = () => void browser.close().catch(() => undefined);
    signal.addEventListener('abort', stop);
    try {
      return await work(browser);
    } catch (error) {
      if (signal.aborted) return late;
      throw error;
    } finally {
      signal.removeEventListener('abort', stop);
      await browser.close().catch(() => undefined);
      proxy.close();
    }
  }
}

const NO_CART = { cartUrl: null, screenshotUrl: null, loggedIn: false };
