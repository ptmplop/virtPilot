// The libvirt side of a network that hands out addresses, with nothing here
// that touches the host.

import { isIP } from 'net';
import { escapeXml, ValidationError } from './validate.js';

// libvirt passes these straight to the dnsmasq it runs for the network.
const DNSMASQ_NS = "xmlns:dnsmasq='http://libvirt.org/schemas/network/dnsmasq/1.0'";
/**
 * Know a VM by its NIC, not by the name it gives itself. systemd-networkd names itself after
 * the machine-id in the guest's disk, which a clone and a VM made from a backup share with the
 * original: dnsmasq then gave all of them one address, the original's.
 */
const IGNORE_CLIENT_ID = 'dhcp-ignore-clid';
export const IGNORE_CLIENT_ID_FLAG = `--${IGNORE_CLIENT_ID}`;

export interface NatNetworkXmlOptions {
  libvirtName: string;
  bridge: string;
  gateway: string;
  prefix: number;
  start: string;
  end: string;
  /** Servers to ask in place of the host's own. */
  dns: readonly string[];
  ignoreClientIds: boolean;
}

export function natNetworkXml(opts: NatNetworkXmlOptions): string {
  const dns = opts.dns.length > 0
    ? `\n  <dns>${opts.dns.map((addr) => `\n    <forwarder addr='${escapeXml(addr)}'/>`).join('')}\n  </dns>`
    : '';
  const xml = `<network>
  <name>${escapeXml(opts.libvirtName)}</name>
  <forward mode='nat'/>
  <bridge name='${escapeXml(opts.bridge)}' stp='on' delay='0'/>${dns}
  <ip address='${escapeXml(opts.gateway)}' prefix='${Math.trunc(opts.prefix)}'>
    <dhcp>
      <range start='${escapeXml(opts.start)}' end='${escapeXml(opts.end)}'/>
    </dhcp>
  </ip>
</network>`;
  return opts.ignoreClientIds ? withClientIdsIgnored(xml) ?? xml : xml;
}

/** A network's definition, told to know its VMs by their NICs. Null when there is nothing to change. */
export function withClientIdsIgnored(xml: string): string | null {
  if (!/<dhcp\b/.test(xml) || xml.includes(IGNORE_CLIENT_ID)) return null;
  const option = `<dnsmasq:option value='${IGNORE_CLIENT_ID}'/>`;
  // Options somebody added by hand stay.
  if (/<\/dnsmasq:options>/.test(xml)) return xml.replace(/<\/dnsmasq:options>/, `  ${option}\n  </dnsmasq:options>`);
  const named = /<network\b[^>]*\bxmlns:dnsmasq=/.test(xml) ? xml : xml.replace(/<network\b/, `<network ${DNSMASQ_NS}`);
  return named.replace(/<\/network>/, `  <dnsmasq:options>\n    ${option}\n  </dnsmasq:options>\n</network>`);
}

/** Whether a network's DHCP server knows VMs by their NICs, going by the definition it runs with. */
export function goesByNics(live: string): boolean {
  return live.includes(IGNORE_CLIENT_ID);
}

/**
 * Whether a copy of this VM asks for an address by its machine-id, which is its source's. A seed of ours has it ask by
 * its network card instead (`dhcp-identifier`), but there is none for a VM with no user on record, and on Arch
 * cloud-init writes systemd-networkd's files itself and leaves that line out (measured).
 */
export function asksByMachineId(source: { username?: string; sourceTemplateFilename?: string } | null): boolean {
  return !source?.username || /^arch(linux)?[^a-z]/i.test(source.sourceTemplateFilename ?? '');
}

/** DNS servers as sent with a new network: none, or a list of addresses. */
export function parseDnsServers(raw: unknown): string[] {
  if (raw === undefined || raw === null || raw === '') return [];
  const items = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[\s,]+/) : null;
  if (!items) throw new ValidationError('DNS servers', raw, 'must be a list of IP addresses');
  const servers: string[] = [];
  for (const item of items) {
    if (item === '') continue;
    if (typeof item !== 'string' || isIP(item.trim()) === 0) throw new ValidationError('DNS server', item, 'must be an IP address');
    if (!servers.includes(item.trim())) servers.push(item.trim());
  }
  if (servers.length > 6) throw new ValidationError('DNS servers', servers, 'at most 6');
  return servers;
}

/** A network's name: shown everywhere, and used for nothing but showing. */
export function parseNetworkTitle(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.trim() : '';
  // eslint-disable-next-line no-control-regex
  if (!name || name.length > 63 || /[\x00-\x1f\x7f]/.test(name)) throw new ValidationError('network name', raw, 'must be 1 to 63 characters');
  return name;
}

export interface HostRoute {
  cidr: string;
  dev: string;
  /** The host is on this network itself, rather than reaching it through a router or a tunnel. */
  direct: boolean;
  /** An address of the host's own, as the local table has them. One on a tunnel can be in no other. */
  own?: true;
}

/** `ip -j -4 route show`: the networks this host is on or has a route to. The default route is no network, but its router is somewhere. */
export function parseHostRoutes(json: string): HostRoute[] {
  let raw: unknown;
  try {
    raw = JSON.parse(json || '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const address = /^\d{1,3}(\.\d{1,3}){3}$/;
  return (raw as Array<Record<string, unknown>>).flatMap((route) => {
    const dev = typeof route.dev === 'string' ? route.dev : '';
    const routers = [route.gateway, ...(Array.isArray(route.nexthops) ? route.nexthops.map((hop: { gateway?: unknown }) => hop?.gateway) : [])]
      .filter((gw): gw is string => typeof gw === 'string' && address.test(gw));
    const dst = typeof route.dst === 'string' && /^\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?$/.test(route.dst) ? route.dst : null;
    // Those are the ones that go with an address of the host's, which the kernel mostly adds itself. A tunnel's have no router either.
    const isOnIt = routers.length === 0 && route.via === undefined && (route.protocol === 'kernel' || typeof route.prefsrc === 'string');
    const network = dst ? [{ cidr: dst.includes('/') ? dst : `${dst}/32`, dev, direct: dev !== '' && isOnIt, ...(route.type === 'local' ? { own: true as const } : {}) }] : [];
    return [...network, ...routers.map((gw) => ({ cidr: `${gw}/32`, dev, direct: true }))];
  });
}

function span(cidr: string): { lo: number; hi: number } {
  const [base, prefix] = cidr.split('/');
  const size = 2 ** (32 - Number(prefix));
  const at = base.split('.').reduce((n, octet) => n * 256 + Number(octet), 0);
  const lo = Math.floor(at / size) * size;
  return { lo, hi: lo + size - 1 };
}

/**
 * The route of the host's that a network of its own on `cidr` would take over, or be lost
 * behind. A wider network behind a router or a tunnel is neither: the new one is simply the more
 * exact route, and carving it out of that is the operator's choice.
 */
export function routeInTheWay(cidr: string, routes: readonly HostRoute[]): HostRoute | null {
  const mine = span(cidr);
  return routes.find((route) => {
    const theirs = span(route.cidr);
    if (mine.lo > theirs.hi || theirs.lo > mine.hi) return false;
    return route.direct || (mine.lo <= theirs.lo && mine.hi >= theirs.hi);
  }) ?? null;
}

/** The IPv4 ranges a libvirt network gives this host an address in. Without a mask libvirt goes by the class of the address (measured). */
export function rangesOf(networkXml: string): string[] {
  return [...networkXml.matchAll(/<ip\b([^>]*)>/g)].flatMap(([, attributes]) => {
    const value = (name: string) => attributes.match(new RegExp(`\\s${name}=['"]([^'"]+)['"]`))?.[1];
    const address = value('address');
    if (!address || isIP(address) !== 4) return [];
    const octets = (value('netmask') ?? '').split('.').map(Number);
    const first = Number(address.split('.')[0]);
    const prefix = value('prefix') ?? (octets.length === 4
      ? octets.map((octet) => octet.toString(2).padStart(8, '0')).join('').lastIndexOf('1') + 1
      : first < 128 ? 8 : first < 192 ? 16 : 24);
    return [`${address}/${prefix}`];
  });
}
