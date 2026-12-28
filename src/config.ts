import { z } from 'zod';

const secret = z.string().min(32, 'at least 32 characters');

const schema = z.object({
  PORT: z.coerce.number().int().default(8080),
  /** Where people reach this service; screenshot links start with it. */
  PUBLIC_URL: z.url().transform((url) => url.replace(/\/$/, '')),
  /** The copilot's key: it may ask for carts, and nothing else. */
  BUYER_WORKER_KEY: secret,
  /** awx-platform's key: it may save and delete supplier logins, and nothing else. */
  BUYER_VAULT_KEY: secret,
  /** Encrypts the saved logins: `openssl rand -hex 32`. Lose it and every login must be re-entered. */
  VAULT_ENCRYPTION_KEY: z.string().regex(/^[0-9a-f]{64}$/i, '64 hex characters'),
  ANTHROPIC_API_KEY: z.string().min(1),
  BUYER_MODEL: z.string().min(1).default('claude-opus-5-6'),
  /** A persistent folder: encrypted logins and recent screenshots. */
  DATA_DIR: z.string().min(1).default('./data'),
  /** Browsers open at once, for carts and lookups together. */
  MAX_PARALLEL_CARTS: z.coerce.number().int().positive().default(3),
  CARTS_PER_COMPANY_PER_HOUR: z.coerce.number().int().positive().default(10),
  CART_TIMEOUT_SECONDS: z.coerce.number().int().min(30).max(900).default(240),
  /** A lookup is one product on one site. */
  LOOKUPS_PER_COMPANY_PER_HOUR: z.coerce.number().int().positive().default(40),
  LOOKUP_TIMEOUT_SECONDS: z.coerce.number().int().min(30).max(300).default(90),
  /** `auto` uses Chromium's own sandbox and falls back, with a warning, where the host forbids it. */
  CHROMIUM_SANDBOX: z.enum(['auto', 'on', 'off']).default('auto'),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (parsed.success) {
    const { BUYER_WORKER_KEY, BUYER_VAULT_KEY } = parsed.data;
    if (BUYER_WORKER_KEY !== BUYER_VAULT_KEY) return parsed.data;
    throw new Error('BUYER_WORKER_KEY and BUYER_VAULT_KEY must differ.');
  }
  const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
  throw new Error(`Bad configuration.\n${problems.join('\n')}`);
}
