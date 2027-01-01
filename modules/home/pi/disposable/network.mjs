import { createHttpHooks } from '@earendil-works/gondolin';
import { BlockList, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';

// Supplement Gondolin's internal-range filter with special-use destinations,
// including the Azure platform address. Accept only global unicast v6, never
// mapped v4, NAT64 well-known prefixes or transition tunnels.
const special = new BlockList();
for (const [ip, bits] of [
  ['168.63.129.16', 32], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
]) special.addSubnet(ip, bits);
for (const [ip, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]])
  special.addSubnet(ip, bits, 'ipv6');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

function publicDestination({ ip, family, protocol, port }, interfaces) {
  if (!((protocol === 'https' && port === 443) || (protocol === 'http' && port === 80))) return false;
  if (![4, 6].includes(family) || isIP(ip) !== family || ip.includes('%')) return false;
  const type = family === 6 ? 'ipv6' : 'ipv4';
  if ((family === 6 && !globalV6.check(ip, type)) || special.check(ip, type)) return false;
  // Refresh for every connection: the Mac can change networks while Pi runs.
  try {
    const local = new BlockList();
    const entries = Object.values(interfaces()).flat();
    if (!entries.length) return false;
    for (const { address, cidr } of entries) {
      const version = isIP(address);
      if (!version) return false;
      if (version !== family) continue;
      const prefix = cidr?.split('/')[1];
      if (!prefix || !/^\d+$/.test(prefix)) return false;
      local.addSubnet(address, Number(prefix), type);
    }
    return !local.check(ip, type);
  } catch { return false; }
}

export function projectNetwork(interfaces = networkInterfaces) {
  const { httpHooks } = createHttpHooks({
    blockInternalRanges: true,
    isRequestAllowed(request) {
      const url = new URL(request.url);
      const name = url.hostname.replace(/\.$/, '');
      return ['https:', 'http:'].includes(url.protocol) && !url.port && request.method !== 'CONNECT' &&
        (name.includes('.') || name.startsWith('[')) && !/(^|\.)(localhost|local|internal|home\.arpa|ts\.net)$/.test(name);
    },
    isIpAllowed: info => publicDestination(info, interfaces),
  });
  return { httpHooks, dns: { mode: 'synthetic', syntheticHostMapping: 'per-host' }, allowWebSockets: false };
}
