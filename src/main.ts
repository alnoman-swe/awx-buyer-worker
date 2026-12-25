import Anthropic from '@anthropic-ai/sdk';
import { Carts } from './carts.ts';
import { loadConfig } from './config.ts';
import { log } from './log.ts';
import { createApp } from './server.ts';
import { Shots } from './shots.ts';
import { Vault } from './vault.ts';

const config = loadConfig();
const vault = new Vault(config.DATA_DIR, config.VAULT_ENCRYPTION_KEY);
const shots = new Shots(config.DATA_DIR);
const client = new Anthropic({ apiKey: config.ANTHROPIC_API_KEY, timeout: 60_000 });
const carts = new Carts(config, client, vault, shots);

const server = createApp({ config, carts, vault, shots });
// Longer than any cart, so a slow one is answered rather than cut off.
server.requestTimeout = (config.CART_TIMEOUT_SECONDS + 30) * 1000;
server.listen(config.PORT, () =>
  log('listening', { port: config.PORT, model: config.BUYER_MODEL }),
);

process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 10_000).unref();
});
