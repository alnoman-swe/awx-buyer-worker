import type Anthropic from '@anthropic-ai/sdk';
import { failed, fillCart, type FoundCart } from './agent.ts';
import { launchBrowser } from './browser.ts';
import type { Config } from './config.ts';
import { startEgressProxy, type Resolve } from './egress-proxy.ts';
import { log } from './log.ts';
import { Shop } from './shop.ts';
import type { Shots } from './shots.ts';
import type { Vault } from './vault.ts';

const HOUR_MS = 60 * 60 * 1000;

export interface CartJob {
  companyId: number;
  allowedDomain: string;
  task: string;
  loginName?: string | undefined;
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
  | 'MAX_PARALLEL_CARTS'
  | 'PUBLIC_URL'
>;

/** Tests point the proxy at a local shop; production leaves both unset. */
type Network = { resolve?: Resolve; ignoreHTTPSErrors?: boolean };

export class BusyError extends Error {}

/** Runs cart jobs: a few at a time, a limited number per company, each in its own browser. */
export class Carts {
  private running = 0;
  private readonly recent = new Map<number, number[]>();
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
    this.admit(job.companyId);
    this.running++;
    const started = Date.now();
    try {
      const reply = await this.run(job);
      const { status, items, loggedIn } = reply;
      const fields = { companyId: job.companyId, domain: job.allowedDomain, status, loggedIn };
      log('cart', { ...fields, items: items.length, ms: Date.now() - started });
      return reply;
    } finally {
      this.running--;
    }
  }

  private admit(companyId: number): void {
    if (this.running >= this.config.MAX_PARALLEL_CARTS)
      throw new BusyError('Busy. Try again soon.');
    const since = Date.now() - HOUR_MS;
    const recent = (this.recent.get(companyId) ?? []).filter((at) => at > since);
    if (recent.length >= this.config.CARTS_PER_COMPANY_PER_HOUR) {
      throw new BusyError('This company reached its hourly limit.');
    }
    this.recent.set(companyId, [...recent, Date.now()]);
  }

  private async run(job: CartJob): Promise<CartReply> {
    const domain = job.allowedDomain;
    const login = job.loginName
      ? await this.vault.find({ companyId: job.companyId, loginName: job.loginName, domain })
      : null;
    const signal = AbortSignal.timeout(this.config.CART_TIMEOUT_SECONDS * 1000);
    const proxy = await startEgressProxy(this.network.resolve);
    const browser = await launchBrowser(proxy.url, this.config.CHROMIUM_SANDBOX).catch((error) => {
      proxy.close();
      throw error;
    });
    // Closing the browser also ends whatever step it is waiting on.
    const stop = () => void browser.close().catch(() => undefined);
    signal.addEventListener('abort', stop);
    try {
      const { ignoreHTTPSErrors = false } = this.network;
      const shop = await Shop.open(browser, domain, login, { ignoreHTTPSErrors });
      const cart = await fillCart(this.client, this.config.BUYER_MODEL, shop, job.task, signal);
      const png = await shop.screenshot().catch(() => null);
      return {
        ...cart,
        cartUrl: cart.status === 'ready_for_payment' ? shop.url() : null,
        screenshotUrl: png
          ? `${this.config.PUBLIC_URL}/shots/${await this.shots.save(png)}.png`
          : null,
        loggedIn: shop.loggedIn,
      };
    } catch (error) {
      if (!signal.aborted) throw error;
      const late = failed('The site took too long.');
      return { ...late, cartUrl: null, screenshotUrl: null, loggedIn: false };
    } finally {
      signal.removeEventListener('abort', stop);
      await browser.close().catch(() => undefined);
      proxy.close();
    }
  }
}
