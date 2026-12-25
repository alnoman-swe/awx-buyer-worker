import { chromium, type Browser } from 'playwright';
import type { Config } from './config.ts';
import { log } from './log.ts';

const ARGS = [
  // Loopback normally skips the proxy; this sends it there too, to be refused.
  '--proxy-bypass-list=<-loopback>',
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--disable-quic',
];

/** A fresh browser for one cart, whose only way out is the egress proxy. */
export async function launchBrowser(
  proxyUrl: string,
  sandbox: Config['CHROMIUM_SANDBOX'],
): Promise<Browser> {
  const launch = (chromiumSandbox: boolean) =>
    chromium.launch({
      chromiumSandbox,
      args: ARGS,
      proxy: { server: proxyUrl },
      // Nothing from this process, its keys above all, reaches the browser.
      env: { HOME: '/tmp', PATH: process.env.PATH ?? '' },
    });
  if (sandbox === 'off') return launch(false);
  try {
    return await launch(true);
  } catch (error) {
    if (sandbox === 'on') throw error;
    log('chromium_sandbox_unavailable', { using: 'container only' });
    return launch(false);
  }
}
