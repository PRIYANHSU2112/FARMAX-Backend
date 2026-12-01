import { BlockList, isIP } from 'node:net';

import type { FastifyRequest } from 'fastify';

/** Loopback, private and link-local ranges: our own proxies (gateway, nginx, Docker networks). */
export const DEFAULT_TRUSTED_PROXY_CIDRS =
  '127.0.0.0/8,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7,fe80::/10';

/** Longest X-Forwarded-For chain that is looked at (the rest is ignored). */
const MAX_HOPS = 20;

const plain = (address: string): string => address.trim().replace(/^::ffff:(?=\d+\.)/i, '');

/** `a,b` → BlockList. Throws on an invalid CIDR, so a typo fails at startup. */
export function parseCidrs(value: string): BlockList {
  const list = new BlockList();
  for (const part of value.split(',').map((p) => p.trim())) {
    if (part === '') continue;
    const [address = '', bits] = part.split('/');
    const family = isIP(address);
    const max = family === 6 ? 128 : 32;
    const prefix = bits === undefined ? max : Number(bits);
    if (family === 0 || bits === '' || !Number.isInteger(prefix) || prefix < 0 || prefix > max)
      throw new Error(`Invalid CIDR "${part}"`);
    list.addSubnet(address, prefix, family === 6 ? 'ipv6' : 'ipv4');
  }
  return list;
}

/**
 * Client IP that a caller cannot fake: X-Forwarded-For is read from the RIGHT (the part our own
 * proxies appended) and every trusted proxy is skipped; the first address that is not one of ours
 * is the client. What the client itself wrote further left is ignored.
 */
export function trustedClientIp(
  socketAddress: string | undefined,
  forwardedFor: string | string[] | undefined,
  trusted: BlockList,
): string {
  const header = Array.isArray(forwardedFor) ? forwardedFor.join(',') : (forwardedFor ?? '');
  const chain = [...header.split(','), socketAddress ?? ''].map(plain).filter((a) => a !== '');
  let client = chain.at(-1) ?? 'unknown';
  for (const address of chain.slice(-MAX_HOPS).reverse()) {
    const family = isIP(address);
    if (family === 0) break; // not an address: nothing to its left can be believed
    client = address;
    if (!trusted.check(address, family === 6 ? 'ipv6' : 'ipv4')) break;
  }
  return client;
}

const parsed = new Map<string, BlockList>();

/** Rate-limit value / audit IP for routes that must not trust client-written headers. */
export const byTrustedIp = (request: FastifyRequest): string => {
  const { TRUSTED_PROXY_CIDRS: cidrs } = request.diScope.resolve('config');
  let list = parsed.get(cidrs);
  if (list === undefined) {
    list = parseCidrs(cidrs);
    parsed.set(cidrs, list);
  }
  return trustedClientIp(
    request.raw.socket.remoteAddress,
    request.headers['x-forwarded-for'],
    list,
  );
};
