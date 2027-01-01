import { describe, it, expect } from 'vitest';
import { buildCloudInitIso, buildNetworkConfig, buildUserData, isSeed, NETWORK_ONLY, nicCloudInitFor } from './cloudInitService.js';
import type { Network } from './networkService.js';

const MAC = '52:54:00:ab:cd:ef';

const network = (over: Partial<Network>): Network => ({
  id: 'n', name: 'n', type: 'nat', cidr: '10.0.1.0/24', gateway: '10.0.1.1', dns: [], bridge: 'vp0', createdAt: '', ...over,
});
const vxlan = (over: Partial<Network> = {}) => network({
  type: 'vxlan', ipMode: 'dhcp', cidr: '10.0.2.0/24', gateway: '10.0.2.1', bridge: 'vp1', vni: 100, mtu: 1450, peers: [], ...over,
});

describe('a NIC on a NAT network', () => {
  it('stays as it was: no MTU, and the guest waits for it', () => {
    const nic = nicCloudInitFor(network({}), MAC, true);
    const yaml = buildNetworkConfig([nic]);
    expect(yaml).toContain('dhcp4: true');
    expect(yaml).not.toContain('mtu');
    expect(yaml).not.toContain('optional');
  });

  it('is known by its MAC address, which a copy of the VM does not share', () => {
    expect(buildNetworkConfig([nicCloudInitFor(network({}), MAC, true)])).toContain('dhcp-identifier: mac');
  });
});

describe('a NIC on a VXLAN', () => {
  it('fits its MTU and never holds up the guest\'s boot', () => {
    const yaml = buildNetworkConfig([nicCloudInitFor(vxlan(), MAC, false)]);
    expect(yaml).toContain('mtu: 1450');
    expect(yaml).toContain('optional: true');
    expect(yaml).toContain('dhcp4: true');
    expect(yaml).toContain('route-metric: 200');
  });

  it('asks for DHCP even when VirtPilot hands out nothing: a router VM may answer', () => {
    const yaml = buildNetworkConfig([nicCloudInitFor(vxlan({ ipMode: 'none', cidr: '', gateway: '' }), MAC, false)]);
    expect(yaml).toContain('dhcp4: true');
    expect(yaml).toContain('optional: true');
  });

  it('takes a static address with no gateway and no DNS', () => {
    const nic = nicCloudInitFor(vxlan({ ipMode: 'static', gateway: '' }), MAC, true, '10.0.2.9');
    expect(nic.ipConfig).toEqual({ mode: 'static', ip: '10.0.2.9', prefix: 24, gateway: '', dns: [] });
    const yaml = buildNetworkConfig([nic]);
    expect(yaml).toContain('"10.0.2.9/24"');
    expect(yaml).not.toContain('routes:');
    // An empty list here is a null to YAML, and cloud-init chokes on it.
    expect(yaml).not.toContain('nameservers');
    expect(yaml).toContain('mtu: 1450');
  });

  it('takes its default route from a gateway when it is the primary NIC and has one', () => {
    const yaml = buildNetworkConfig([nicCloudInitFor(vxlan({ ipMode: 'static', gateway: '10.0.2.254' }), MAC, true, '10.0.2.9')]);
    expect(yaml).toContain('via: "10.0.2.254"');
  });

  it('takes no route when it is not primary', () => {
    const yaml = buildNetworkConfig([nicCloudInitFor(vxlan({ ipMode: 'static', gateway: '10.0.2.254' }), MAC, false, '10.0.2.9')]);
    expect(yaml).not.toContain('routes:');
  });
});

describe('buildNetworkConfig', () => {
  it('refuses a junk MTU rather than writing it into the seed', () => {
    expect(() => buildNetworkConfig([{ mac: MAC, isPrimary: true, ipConfig: { mode: 'dhcp' }, mtu: Number('x') }])).toThrow(/MTU/);
  });

  it('still refuses a junk gateway', () => {
    expect(() => buildNetworkConfig([{ mac: MAC, isPrimary: true, ipConfig: { mode: 'static', ip: '10.0.0.2', prefix: 24, gateway: 'x', dns: [] } }])).toThrow(/gateway/);
  });
});

describe('what a guest is told about its user', () => {
  const user = { hostname: 'web', username: 'qa', sshKeys: ['ssh-ed25519 AAAA host'] };

  it('has the hash of the password, in the one place that every cloud-init reads and none complains about', () => {
    const data = buildUserData({ ...user, passwordHash: '$6$salt$./hash' });
    expect(data).toContain('\n    lock_passwd: false\n    hashed_passwd: "$6$salt$./hash"\n    ssh_authorized_keys:\n');
    expect(data).not.toContain('chpasswd');
  });

  it('is given no password that no guest could take, and nothing is written for one', async () => {
    const seed = (password: string) => buildCloudInitIso('00000000-0000-4000-8000-000000000000', { ...user, password, nics: [] });
    await expect(seed('x'.repeat(257))).rejects.toThrow('at most 256 bytes');
    await expect(seed('€'.repeat(86))).rejects.toThrow('at most 256 bytes');
    await expect(seed('two\nlines')).rejects.toThrow('control characters');
  });

  it('can become root with sudo, and with doas where there is no sudo', () => {
    const lines = buildUserData({ ...user, username: 'my-user', passwordHash: '$6$salt$hash' }).split('\n');
    // As text: a list is a warning to cloud-init before 24.2.
    expect(lines).toContain('    sudo: "ALL=(ALL) NOPASSWD:ALL"');
    expect(lines.filter((line) => line.includes('chpasswd'))).toEqual([]);
    expect(lines.filter((line) => line.includes('doas'))).toEqual([
      `  - sh -c '! command -v sudo >/dev/null && [ -d /etc/doas.d ] && echo "permit nopass my-user" > /etc/doas.d/virtpilot.conf || true'`,
    ]);
    // Either would end a plain YAML scalar in the middle of a command.
    expect(lines.slice(lines.indexOf('runcmd:') + 1).some((line) => / #|: /.test(line))).toBe(false);
  });

  // usermod before sed, as it gives the field today's date as well: one that has expired keeps out whoever has the key.
  const set = '{ usermod -p "*" qa || sed -i "s/^qa:[^:]*:/qa:*:/" /etc/shadow; } || true';

  it('gets in with a key without a password, on Alpine too', () => {
    const data = buildUserData(user);
    expect(data).toContain('\n    shell: /bin/sh\n    ssh_authorized_keys:\n      - "ssh-ed25519 AAAA host"\nssh_pwauth: True\n');
    // Its sshd refuses the key of an account that has a "!" there and nothing else.
    expect(data.split('\n').at(-1)).toBe(`  - sh -c '{ grep "^qa:!" /etc/shadow; } >/dev/null 2>&1 && ${set}'`);
  });

  it('keeps the password on the disk of a copy where nobody knows it: an empty one would take its place, and saying nothing would lock it', () => {
    const data = buildUserData({ ...user, copied: true });
    expect(data).not.toContain('hashed_passwd');
    expect(data).toContain('\n    lock_passwd: false\n    ssh_authorized_keys:');
    // Stored as a hash, as on Rocky up to 2.18.3, an empty one is only told by trying it. Not as root, who needs none.
    const last = data.split('\n').at(-1)!;
    expect(last).toBe(`  - sh -c '{ grep "^qa:!*:" /etc/shadow || unix_chkpwd qa nullok </dev/null || echo | su -s /bin/sh nobody -c "su qa -c true"; } >/dev/null 2>&1 && ${set}'`);
    // None at all, or nothing but a lock, can be seen.
    const seen = new RegExp(last.match(/grep "(.*?)"/)![1]);
    expect(['', '!', '!!', '*', '$6$salt$hash', '!$6$salt$hash'].map((field) => seen.test(`qa:${field}:20000:0:99999:7:::`))).toEqual([true, true, true, false, false, false]);
    expect(buildUserData({ ...user, copied: true, passwordHash: '$6$salt$hash' })).not.toMatch(/shadow|nobody/);
  });
});

describe('a copy that stays what its source is', () => {
  it('has cloud-init set up its network cards and nothing else', () => {
    expect(NETWORK_ONLY).toMatch(/^#cloud-config\n/);
    for (const stage of ['init', 'config', 'final']) expect(NETWORK_ONLY).toContain(`\ncloud_${stage}_modules: []\n`);
    expect(NETWORK_ONLY).not.toMatch(/user|\nhostname|ssh/);
  });
});

describe('isSeed', () => {
  it('knows a seed by its name, as in a backup from another host it is in a folder this one has not', () => {
    expect(isSeed('/srv/vp/cloud-init/3633a961-f385-4494-8df1-237787710c4f-seed.iso')).toBe(true);
    expect(isSeed('/var/lib/virtpilot/isos/my-seed.iso')).toBe(false);
    expect(isSeed('')).toBe(false);
  });
});
