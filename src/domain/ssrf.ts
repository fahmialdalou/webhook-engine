import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { BlockList, isIP, type LookupFunction } from 'node:net';

const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['100::', 64],
  ['2001:db8::', 32],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  blocked.addSubnet(network, prefix, 'ipv6');
}

/** True when the address is loopback, private, link-local, reserved or otherwise not public. */
export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return blocked.check(address, 'ipv4');
  if (family === 6) {
    const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
    if (mapped?.[1]) return blocked.check(mapped[1], 'ipv4');
    return blocked.check(address, 'ipv6');
  }
  return true;
}

export type OutboundPolicy = {
  allowHttp: boolean;
  allowedPrivateHosts: readonly string[];
};

export class BlockedTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BlockedTargetError';
  }
}

function stripBrackets(hostname: string): string {
  return hostname.startsWith('[') ? hostname.slice(1, -1) : hostname;
}

function isAllowlisted(hostname: string, policy: OutboundPolicy): boolean {
  return policy.allowedPrivateHosts.includes(hostname.toLowerCase());
}

/** Static checks that need no DNS: scheme, credentials and literal IP addresses. */
export function validateTargetUrl(raw: string, policy: OutboundPolicy): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BlockedTargetError('URL is not valid');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && policy.allowHttp)) {
    throw new BlockedTargetError(`scheme ${url.protocol} is not allowed`);
  }
  if (url.username || url.password) throw new BlockedTargetError('credentials in URL are not allowed');
  const host = stripBrackets(url.hostname);
  if (isIP(host) && isPrivateAddress(host) && !isAllowlisted(host, policy)) {
    throw new BlockedTargetError(`address ${host} is not publicly routable`);
  }
  return url;
}

/**
 * DNS lookup used by the outbound HTTP agent. Validating inside the connection's own lookup
 * means the address we check is the address we connect to, which closes the DNS-rebinding
 * window that a separate "resolve, then fetch" check would leave open.
 */
export function createGuardedLookup(policy: OutboundPolicy): LookupFunction {
  return (hostname, options, callback) => {
    dnsLookup(hostname, { ...options, all: true }, (error, addresses: LookupAddress[]) => {
      if (error) return callback(error, '', 0);
      const allowPrivate = isAllowlisted(hostname, policy);
      const usable = addresses.filter((entry) => allowPrivate || !isPrivateAddress(entry.address));
      if (usable.length === 0) {
        const blockedError = new BlockedTargetError(`${hostname} resolves to a non-public address`);
        return callback(Object.assign(blockedError, { code: 'EBLOCKED' }), '', 0);
      }
      if (options.all) return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, usable);
      const [first] = usable;
      if (!first) return callback(new BlockedTargetError(`${hostname} did not resolve`), '', 0);
      return callback(null, first.address, first.family);
    });
  };
}
