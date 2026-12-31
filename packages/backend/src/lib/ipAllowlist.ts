// Who may reach the dashboard, by address: single addresses and ranges, IPv4 and
// IPv6. An empty list is everybody.

import net from 'net';

/** An IPv4 client on a socket that takes both kinds shows up as ::ffff:a.b.c.d. */
export const plainIp = (ip: string | undefined): string | undefined => ip?.replace(/^::ffff:(?=\d+\.)/i, '');

function parseEntry(entry: string): { address: string; prefix: number; version: number } | null {
  const [written, prefix, ...rest] = entry.split('/');
  const version = written.includes('%') ? 0 : net.isIP(written);
  if (version === 0 || rest.length > 0 || (prefix !== undefined && !/^\d{1,3}$/.test(prefix))) return null;
  const bits = version === 4 ? 32 : 128;
  const wanted = prefix === undefined ? bits : Number(prefix);
  if (wanted > bits) return null;
  const address = plainIp(written)!;
  return address !== written && wanted >= 96 ? { address, prefix: wanted - 96, version: 4 } : { address: written, prefix: wanted, version };
}

export const isAllowlistEntry = (entry: string): boolean => parseEntry(entry) !== null;

/** An entry that can't be read matches nobody. */
export function isIpAllowed(clientIp: string | undefined, allowlist: readonly string[]): boolean {
  if (allowlist.length === 0) return true;
  const ip = plainIp(clientIp)?.replace(/%.*$/, '') ?? '';
  const version = net.isIP(ip);
  if (version === 0) return false;
  const family = version === 4 ? 'ipv4' : 'ipv6';
  const allowed = new net.BlockList();
  for (const entry of allowlist) {
    const range = parseEntry(entry.trim());
    // Only the client's own kind: Node finds every IPv4 address inside ::/0 as well.
    if (range?.version === version) allowed.addSubnet(range.address, range.prefix, family);
  }
  return allowed.check(ip, family);
}
