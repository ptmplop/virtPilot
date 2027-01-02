import { describe, expect, it } from 'vitest';
import { asksByMachineId, goesByNics, natNetworkXml, parseDnsServers, parseHostRoutes, parseNetworkTitle, rangesOf, routeInTheWay, withClientIdsIgnored } from './natNetwork.js';

const base = { libvirtName: 'virtpilot-1a2b3c4d', bridge: 'vp1', gateway: '10.0.2.1', prefix: 24, start: '10.0.2.2', end: '10.0.2.254', dns: [], ignoreClientIds: true };

describe('natNetworkXml', () => {
  it('tells dnsmasq to know VMs by their NICs', () => {
    const xml = natNetworkXml(base);
    expect(xml).toContain("xmlns:dnsmasq='http://libvirt.org/schemas/network/dnsmasq/1.0'");
    expect(xml).toContain("<dnsmasq:option value='dhcp-ignore-clid'/>");
    expect(xml.trim().endsWith('</network>')).toBe(true);
  });

  it('leaves the option out for a dnsmasq that does not know it', () => {
    expect(natNetworkXml({ ...base, ignoreClientIds: false })).not.toContain('dnsmasq');
  });

  it('sends questions to the servers given, and only then', () => {
    expect(natNetworkXml(base)).not.toContain('<dns>');
    const xml = natNetworkXml({ ...base, dns: ['9.9.9.9', '2620:fe::fe'] });
    expect(xml).toContain("<forwarder addr='9.9.9.9'/>");
    expect(xml).toContain("<forwarder addr='2620:fe::fe'/>");
    // libvirt's schema wants <dns> ahead of <ip>.
    expect(xml.indexOf('<dns>')).toBeLessThan(xml.indexOf('<ip '));
  });
});

describe('withClientIdsIgnored', () => {
  const saved = `<network connections='3'>
  <name>virtpilot-1a2b3c4d</name>
  <uuid>9d1576f3-ee89-436d-ab1f-6815f23266ab</uuid>
  <ip address='10.0.1.1' netmask='255.255.255.0'>
    <dhcp>
      <range start='10.0.1.2' end='10.0.1.254'/>
      <host mac='52:54:00:00:00:01' ip='10.0.1.9'/>
    </dhcp>
  </ip>
</network>
`;
  it('changes nothing else about a network that is there already', () => {
    const next = withClientIdsIgnored(saved)!;
    expect(next).toContain('<uuid>9d1576f3-ee89-436d-ab1f-6815f23266ab</uuid>');
    expect(next).toContain("<host mac='52:54:00:00:00:01' ip='10.0.1.9'/>");
    expect(next).toContain("connections='3'>");
    expect(next.match(/dhcp-ignore-clid/g)).toHaveLength(1);
  });

  it('has nothing to do the second time, or without DHCP', () => {
    expect(withClientIdsIgnored(withClientIdsIgnored(saved)!)).toBeNull();
    expect(withClientIdsIgnored("<network><name>x</name><bridge name='vpbr7'/></network>")).toBeNull();
  });

  it('keeps options added by hand', () => {
    const own = saved
      .replace("<network connections='3'>", "<network xmlns:dnsmasq='http://libvirt.org/schemas/network/dnsmasq/1.0'>")
      .replace('</network>', "  <dnsmasq:options>\n    <dnsmasq:option value='log-dhcp'/>\n  </dnsmasq:options>\n</network>");
    const next = withClientIdsIgnored(own)!;
    expect(next).toContain("value='log-dhcp'");
    expect(next).toContain("value='dhcp-ignore-clid'");
    expect(next.match(/xmlns:dnsmasq/g)).toHaveLength(1);
    expect(next.match(/<dnsmasq:options>/g)).toHaveLength(1);
  });
});

describe('goesByNics', () => {
  it('is so for what is made now, and for what was brought up to date and started again', () => {
    const before = natNetworkXml({ ...base, ignoreClientIds: false });
    expect(goesByNics(natNetworkXml(base))).toBe(true);
    expect(goesByNics(before)).toBe(false);
    expect(goesByNics(withClientIdsIgnored(before)!)).toBe(true);
  });
});

describe('asksByMachineId', () => {
  it('is so for a guest that gets no seed of ours', () => {
    expect(asksByMachineId(null)).toBe(true);
    expect(asksByMachineId({ username: '' })).toBe(true);
    expect(asksByMachineId({ username: 'ubuntu', sourceTemplateFilename: 'ubuntu-24.04.img' })).toBe(false);
    expect(asksByMachineId({ username: 'ubuntu' })).toBe(false);
  });

  it('is so for Arch, seed or not', () => {
    for (const file of ['arch-latest.qcow2', 'Arch-Linux-x86_64-cloudimg.qcow2', 'archlinux.qcow2']) expect(asksByMachineId({ username: 'arch', sourceTemplateFilename: file })).toBe(true);
    expect(asksByMachineId({ username: 'me', sourceTemplateFilename: 'archive.qcow2' })).toBe(false);
  });
});

describe('parseDnsServers', () => {
  it('takes a list or text, and nothing', () => {
    expect(parseDnsServers(undefined)).toEqual([]);
    expect(parseDnsServers('')).toEqual([]);
    expect(parseDnsServers(['8.8.8.8', ' 8.8.8.8 ', ''])).toEqual(['8.8.8.8']);
    expect(parseDnsServers('9.9.9.9, 1.1.1.1')).toEqual(['9.9.9.9', '1.1.1.1']);
  });
  it('refuses what is no address', () => {
    expect(() => parseDnsServers(['x'])).toThrow(/must be an IP address/);
    expect(() => parseDnsServers(['8.8.8.999'])).toThrow();
    expect(() => parseDnsServers({})).toThrow();
    expect(() => parseDnsServers([8])).toThrow();
    expect(() => parseDnsServers(["1.1.1.1'/><x"])).toThrow();
  });
});

describe('parseNetworkTitle', () => {
  it('allows spaces, as names always have', () => {
    expect(parseNetworkTitle('  Office LAN ')).toBe('Office LAN');
  });
  it('refuses nothing, too much and control characters', () => {
    for (const bad of ['', '   ', 'x'.repeat(64), 'a\nb', 7, undefined]) expect(() => parseNetworkTitle(bad)).toThrow(/network name/);
  });
});

const ROUTES = parseHostRoutes(JSON.stringify([
  { dst: 'default', gateway: '203.0.113.65', dev: 'eth0' },
  { dst: '10.0.0.0/8', gateway: '10.7.0.1', dev: 'eth1' },
  { dst: '10.7.0.0/24', dev: 'eth1', protocol: 'kernel', scope: 'link', prefsrc: '10.7.0.9' },
  { dst: '10.0.1.0/24', dev: 'vp0', protocol: 'kernel', scope: 'link', prefsrc: '10.0.1.1' },
  { dst: '10.9.0.0/16', dev: 'eth2', protocol: 'dhcp', scope: 'link', prefsrc: '10.9.3.4' },
  { dst: '100.64.0.7', dev: 'tailscale0' },
  { dst: '192.168.0.0/17', dev: 'wg0', scope: 'link' },
  { dst: '172.20.0.0/16', nexthops: [{ gateway: '10.7.0.2', dev: 'eth1' }, { gateway: '10.7.0.3', dev: 'eth1' }] },
  { type: 'blackhole', dst: '192.168.99.0/26' },
]));

describe('parseHostRoutes', () => {
  it('reads networks, single hosts and routers', () => {
    expect(ROUTES).toContainEqual({ cidr: '10.7.0.0/24', dev: 'eth1', direct: true });
    expect(ROUTES).toContainEqual({ cidr: '100.64.0.7/32', dev: 'tailscale0', direct: false });
    expect(ROUTES).toContainEqual({ cidr: '10.0.0.0/8', dev: 'eth1', direct: false });
    expect(ROUTES).toContainEqual({ cidr: '203.0.113.65/32', dev: 'eth0', direct: true });
    expect(ROUTES).toContainEqual({ cidr: '172.20.0.0/16', dev: '', direct: false });
    expect(ROUTES).toContainEqual({ cidr: '10.7.0.3/32', dev: '', direct: true });
  });
  it('reads junk as nothing', () => {
    expect(parseHostRoutes('')).toEqual([]);
    expect(parseHostRoutes('{')).toEqual([]);
    expect(parseHostRoutes('{}')).toEqual([]);
  });
});

describe('routeInTheWay', () => {
  it('keeps a network off the ones the host is on, whichever is the larger', () => {
    expect(routeInTheWay('10.7.0.0/24', ROUTES)?.dev).toBe('eth1');
    expect(routeInTheWay('10.7.0.128/25', ROUTES)?.dev).toBe('eth1');
    expect(routeInTheWay('10.7.0.0/16', ROUTES)?.dev).toBe('eth1');
    expect(routeInTheWay('10.9.8.0/24', ROUTES)?.dev).toBe('eth2');
  });
  it('keeps it off a router and off somewhere the host has a route to', () => {
    expect(routeInTheWay('203.0.113.64/28', ROUTES)?.cidr).toBe('203.0.113.65/32');
    expect(routeInTheWay('192.168.99.0/24', ROUTES)?.cidr).toBe('192.168.99.0/26');
    expect(routeInTheWay('172.16.0.0/12', ROUTES)?.cidr).toBe('172.20.0.0/16');
    expect(routeInTheWay('100.64.0.0/24', ROUTES)?.dev).toBe('tailscale0');
  });
  it('lets one be carved out of a wider network behind a router or a tunnel', () => {
    expect(routeInTheWay('10.0.2.0/24', ROUTES)).toBeNull();
    expect(routeInTheWay('172.20.5.0/24', ROUTES)).toBeNull();
    expect(routeInTheWay('192.168.50.0/24', ROUTES)).toBeNull();
    expect(routeInTheWay('192.168.0.0/16', ROUTES)?.dev).toBe('wg0');
  });
  it("keeps it off the host's own address on a tunnel", () => {
    const own = parseHostRoutes(JSON.stringify([
      { type: 'local', dst: '192.168.77.2', dev: 'wg0', protocol: 'kernel', scope: 'host', prefsrc: '192.168.77.2', flags: [] },
      { type: 'local', dst: '127.0.0.0/8', dev: 'lo', protocol: 'kernel', scope: 'host', prefsrc: '127.0.0.1', flags: [] },
    ]));
    expect(routeInTheWay('192.168.77.0/24', [...ROUTES, ...own])).toEqual({ cidr: '192.168.77.2/32', dev: 'wg0', direct: true, own: true });
    expect(routeInTheWay('192.168.78.0/24', [...ROUTES, ...own])).toBeNull();
    expect(routeInTheWay('127.9.0.0/24', own)?.dev).toBe('lo');
  });
  it('has nothing against an address range nobody uses', () => {
    expect(routeInTheWay('192.168.150.0/24', ROUTES)).toBeNull();
    expect(routeInTheWay('10.0.2.0/24', [])).toBeNull();
  });
});

describe('rangesOf', () => {
  const network = (...ips: string[]) => `<network>
  <name>default</name>
  <forward mode='nat'/>
  <bridge name='virbr0' stp='on' delay='0'/>
  ${ips.join('\n  ')}
</network>`;

  it('reads a mask as libvirt writes it, and a prefix', () => {
    expect(rangesOf(network(`<ip address='192.168.122.1' netmask='255.255.255.0'>
    <dhcp>
      <range start='192.168.122.2' end='192.168.122.254'/>
      <host mac='52:54:00:00:00:01' ip='192.168.122.9'/>
    </dhcp>
  </ip>`))).toEqual(['192.168.122.1/24']);
    expect(rangesOf(network("<ip address='10.4.0.1' netmask='255.255.240.0'/>"))).toEqual(['10.4.0.1/20']);
    expect(rangesOf(network("<ip address='10.4.0.1' prefix='22'>\n  </ip>"))).toEqual(['10.4.0.1/22']);
  });
  it('goes by the class of the address without either', () => {
    expect(rangesOf(network("<ip address='10.4.0.1'>\n  </ip>"))).toEqual(['10.4.0.1/8']);
    expect(rangesOf(network("<ip address='172.31.9.1'/>"))).toEqual(['172.31.9.1/16']);
    expect(rangesOf(network("<ip address='192.168.7.1'/>"))).toEqual(['192.168.7.1/24']);
  });
  it('reads every address there is, and leaves IPv6 out', () => {
    expect(rangesOf(network("<ip address='10.4.0.1' prefix='24'/>", "<ip family='ipv6' address='fd00:9::1' prefix='64'/>", "<ip family='ipv4' address='10.5.0.1' prefix='24'/>")))
      .toEqual(['10.4.0.1/24', '10.5.0.1/24']);
    expect(rangesOf(network())).toEqual([]);
  });
});
