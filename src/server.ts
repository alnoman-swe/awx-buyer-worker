import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { z } from 'zod';
import { BusyError, type Carts } from './carts.ts';
import type { Config } from './config.ts';
import { cleanDomain } from './guards.ts';
import { log } from './log.ts';
import { ShopError } from './shop.ts';
import type { Shots } from './shots.ts';
import type { Vault } from './vault.ts';

const MAX_BODY = 16_384;

const domain = z.string().transform((value, ctx) => {
  const clean = cleanDomain(value);
  if (clean) return clean;
  ctx.addIssue({ code: 'custom', message: 'not a public domain' });
  return z.NEVER;
});
const companyId = z.number().int().positive();
const loginName = z.string().regex(/^[\w.@-]{1,200}$/);

const watchId = z.string().regex(/^[0-9a-f]{48}$/);
const viewer = z.string().regex(/^[\w:.-]{1,100}$/);
const watch = z.object({ id: watchId, viewer });

const cartJob = z.object({
  companyId,
  allowedDomain: domain,
  task: z.string().trim().min(1).max(500),
  loginName: loginName.optional(),
  watch: watch.optional(),
  stopBefore: z.literal('payment'),
});
const lookupJob = z.object({
  companyId,
  allowedDomain: domain,
  query: z.string().trim().min(1).max(300),
  loginName: loginName.optional(),
  watch: watch.optional(),
});
const loginRef = z.object({ companyId, loginName, domain });
const savedLogin = loginRef.extend({
  username: z.string().trim().min(1).max(200),
  password: z.string().min(1).max(200),
});

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const digest = (text: string) => createHash('sha256').update(text).digest();

function requireKey(req: IncomingMessage, key: string): void {
  const given = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
  if (!timingSafeEqual(digest(given), digest(key))) throw new HttpError(401, 'Unauthorized');
}

async function readBody<T>(req: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, 'Too large');
    chunks.push(chunk);
  }
  let json: unknown;
  try {
    json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Expected JSON');
  }
  const parsed = schema.safeParse(json);
  if (parsed.success) return parsed.data;
  // Field names only: a value here could be a password.
  const fields = parsed.error.issues.map((issue) => issue.path.join('.')).join(', ');
  throw new HttpError(400, `Invalid: ${fields}`);
}

function send(res: ServerResponse, status: number, body?: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(body === undefined ? undefined : JSON.stringify(body));
}

type Deps = {
  config: Pick<Config, 'BUYER_WORKER_KEY' | 'BUYER_VAULT_KEY'>;
  carts: Pick<Carts, 'build' | 'find' | 'watches'>;
  vault: Vault;
  shots: Shots;
};

export function createApp({ config, carts, vault, shots }: Deps): Server {
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { pathname, searchParams } = new URL(req.url ?? '/', 'http://worker');
    const route = `${req.method} ${pathname}`;

    if (route === 'GET /health') return send(res, 200, { ok: true });

    const shot = req.method === 'GET' && /^\/shots\/([0-9a-f]+)\.png$/.exec(pathname);
    if (shot) {
      const png = await shots.read(shot[1]!);
      if (!png) throw new HttpError(404, 'Not found');
      res.writeHead(200, {
        'content-type': 'image/png',
        'cache-control': 'private, no-store',
        'x-robots-tag': 'noindex',
      });
      res.end(png);
      return;
    }

    if (route === 'POST /carts') {
      requireKey(req, config.BUYER_WORKER_KEY);
      return send(res, 200, await carts.build(await readBody(req, cartJob)));
    }

    if (route === 'POST /offers') {
      requireKey(req, config.BUYER_WORKER_KEY);
      return send(res, 200, await carts.find(await readBody(req, lookupJob)));
    }

    const watched = req.method === 'GET' && /^\/watch\/([0-9a-f]{48})$/.exec(pathname);
    if (watched) {
      requireKey(req, config.BUYER_WORKER_KEY);
      // Without `after`, the steps alone.
      const after = searchParams.has('after') ? Number(searchParams.get('after')) : undefined;
      const view = await carts.watches.view(watched[1]!, searchParams.get('viewer') ?? '', after);
      if (!view) throw new HttpError(404, 'Not found');
      return send(res, 200, view);
    }

    if (pathname === '/logins') {
      requireKey(req, config.BUYER_VAULT_KEY);
      if (req.method === 'GET') {
        const id = companyId.safeParse(Number(searchParams.get('companyId')));
        if (!id.success) throw new HttpError(400, 'Invalid: companyId');
        return send(res, 200, { domains: await vault.domains(id.data) });
      }
      if (req.method === 'PUT') {
        const { username, password, ...ref } = await readBody(req, savedLogin);
        await vault.save(ref, { username, password });
        log('login_saved', { companyId: ref.companyId, domain: ref.domain });
        return send(res, 204);
      }
      if (req.method === 'DELETE') {
        const ref = await readBody(req, loginRef);
        const removed = await vault.remove(ref);
        log('login_removed', { companyId: ref.companyId, domain: ref.domain, removed });
        return send(res, 204);
      }
    }
    throw new HttpError(404, 'Not found');
  }

  return createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (res.headersSent) return void res.destroy();
      if (error instanceof HttpError) return send(res, error.status, { error: error.message });
      if (error instanceof BusyError) return send(res, 429, { error: error.message });
      if (error instanceof ShopError) return send(res, 502, { error: error.message });
      log('request_failed', { error: error instanceof Error ? error.name : 'unknown' });
      send(res, 500, { error: 'Something went wrong.' });
    });
  });
}
