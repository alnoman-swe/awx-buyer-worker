import { lookup } from 'node:dns/promises';
import { createServer, type Server } from 'node:http';
import { BlockList, connect, isIP, isIPv6, type AddressInfo, type Socket } from 'node:net';
import { isPaymentHost } from './guards.ts';
import { log } from './log.ts';

const privateRanges = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3],
] as const) {
  privateRanges.addSubnet(net, bits, 'ipv4');
}

/** Only ordinary public addresses. IPv6 is limited to 2000::/3, minus the ranges that wrap IPv4. */
export function isPublicAddress(address: string): boolean {
  if (!isIPv6(address)) return isIP(address) === 4 && !privateRanges.check(address, 'ipv4');
  const first = parseInt(address.split(':')[0] || '0', 16);
  const second = parseInt(address.split(':')[1] || '0', 16);
  if (first < 0x2000 || first > 0x3fff) return false;
  return first !== 0x2002 && !(first === 0x2001 && second === 0);
}

export type Resolve = (host: string) => Promise<{ address: string; port: number }>;

/** Looks the name up once and connects to that answer, so it can't change after the check. */
export const resolvePublic: Resolve = async (host) => {
  const found = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
  if (found.length === 0 || !found.every(({ address }) => isPublicAddress(address))) {
    throw new Error('not a public address');
  }
  return { address: found[0]!.address, port: 443 };
};

/**
 * The browser's only way out. It carries https to public addresses and nothing else, so a page
 * can't reach this machine, the private network or a payment company, whatever it tries.
 */
export async function startEgressProxy(
  resolve: Resolve = resolvePublic,
): Promise<{ url: string; close: () => void }> {
  const sockets = new Set<Socket>();
  const track = (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket)).on('error', () => socket.destroy());
  };
  // Plain http arrives here as an ordinary request; https arrives as CONNECT.
  const server: Server = createServer((_req, res) => res.writeHead(403).end());
  server.on('connection', track);
  server.on('connect', async (req, client: Socket, head: Buffer) => {
    const refuse = (reason: string) => {
      log('egress_refused', { reason });
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    };
    const match = /^\[?([^\]]+?)\]?:(\d+)$/.exec(req.url ?? '');
    const host = match?.[1]?.toLowerCase() ?? '';
    if (!host || match![2] !== '443') return refuse('port');
    if (isPaymentHost(host)) return refuse('payment host');
    try {
      const { address, port } = await resolve(host);
      const upstream = connect(port, address, () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        upstream.pipe(client).pipe(upstream);
      });
      track(upstream);
      upstream.on('close', () => client.destroy());
      client.on('close', () => upstream.destroy());
    } catch {
      refuse('address');
    }
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}
