import { describe, it, expect } from 'vitest';
import { orderForOnce, withNoBootAddress, withBootOrder, withDiskSource, withEmptyDrive, withNoneEmptyOnUsb, withNvramAt, withoutDiscs, withoutClaims } from './domainEdits.js';
import { parseDomainDisks } from './domainDisks.js';

const VM = `<domain type='kvm'>
  <os>
    <type arch='x86_64' machine='pc-q35-8.2'>hvm</type>
    <boot dev='cdrom'/>
    <boot dev='hd'/>
  </os>
  <devices>
    <disk type='file' device='disk'>
      <driver name='qemu' type='qcow2' cache='none' io='native' discard='unmap'/>
      <source file='/srv/My $1 &amp; co/disk.qcow2' index='3'/>
      <backingStore type='file' index='4'>
        <format type='qcow2'/>
        <source file='/srv/templates/noble.img'/>
        <backingStore/>
      </backingStore>
      <target dev='vda' bus='virtio'/>
    </disk>
    <disk type='file' device='cdrom'>
      <driver name='qemu' type='raw'/>
      <source file='/srv/cloud-init/a-seed.iso'/>
      <target dev='sda' bus='sata'/>
      <readonly/>
    </disk>
    <disk type='file' device='cdrom'>
      <driver name='qemu' type='raw'/>
      <source file='/srv/isos/debian.iso'/>
      <target dev='sdb' bus='sata' tray='open'/>
      <readonly/>
    </disk>
    <disk type='file' device='disk'>
      <driver name='qemu' type='qcow2'/>
      <source file='/srv/vms/extra-disk-1.qcow2'/>
      <target dev='vdb' bus='virtio'/>
    </disk>
    <interface type='bridge'><target dev='vda'/><boot order='1'/></interface>
  </devices>
</domain>`;

const sources = (xml: string) => Object.fromEntries(parseDomainDisks(xml).map((d) => [d.target, d.source]));
const isSeed = (file: string) => file.endsWith('-seed.iso');

describe('withDiskSource', () => {
  it('points only the disk asked for at another file, whatever is in either path', () => {
    const after = withDiskSource(VM, 'vda', "/mnt/SAN $& 'A'/disk.qcow2");
    expect(sources(after)).toEqual({ ...sources(VM), vda: "/mnt/SAN $& 'A'/disk.qcow2" });
  });

  it('forgets the old file\'s layers and leaves the rest of the element alone', () => {
    const [vda] = parseDomainDisks(withDiskSource(VM, 'vda', '/x.qcow2'));
    expect(vda.under).toEqual([]);
    expect(vda.xml).toContain("cache='none' io='native' discard='unmap'");
  });

  it('changes nothing for a disk the VM does not have', () => {
    expect(withDiskSource(VM, 'vdz', '/x.qcow2')).toBe(VM);
  });
});

describe('withNvramAt', () => {
  const at = (nvram: string) => withNvramAt(`<os>${nvram}</os>`, '/vms/R&D/$1.fd');

  it('changes the file, and keeps what it was made from', () => {
    expect(at('<nvram>/vms/a.fd</nvram>')).toBe('<os><nvram>/vms/R&amp;D/$1.fd</nvram></os>');
    expect(at("<nvram template='/usr/share/OVMF/OVMF_VARS_4M.fd' format='raw'>/vms/a.fd</nvram>")).toBe("<os><nvram template='/usr/share/OVMF/OVMF_VARS_4M.fd' format='raw'>/vms/R&amp;D/$1.fd</nvram></os>");
  });

  it('puts one in a file that the source has given in the other form, or on a device, which two VMs can\'t share', () => {
    expect(at("<nvram template='/v.fd' type='file'>\n      <source file='/vms/a.fd'/>\n    </nvram>")).toBe("<os><nvram template='/v.fd'>/vms/R&amp;D/$1.fd</nvram></os>");
    expect(at("<nvram type='block'>\n      <source dev='/dev/vg/a_vars'/>\n    </nvram>")).toBe('<os><nvram>/vms/R&amp;D/$1.fd</nvram></os>');
  });

  it('leaves one alone that libvirt has yet to give a file, and a VM with a BIOS', () => {
    expect(at("<nvram template='/v.fd'/>")).toBe("<os><nvram template='/v.fd'/></os>");
    expect(at("<type arch='x86_64'>hvm</type>")).toBe("<os><type arch='x86_64'>hvm</type></os>");
  });
});

describe('withoutDiscs', () => {
  it('empties a drive and keeps it', () => {
    const after = withoutDiscs(VM, ['/srv/isos/debian.iso', '/srv/vms/extra-disk-1.qcow2']);
    expect(sources(after)).toEqual({ ...sources(VM), sdb: '' });
    expect(after).toContain("<target dev='sdb' bus='sata' tray='open'/>");
  });

  it('has a drive that was on USB on SATA, as QEMU takes none that is empty there', () => {
    const usb = VM.replace(/<target dev='sdb' bus='sata' tray='open'\/>/, "<target dev='sdb' bus='usb' removable='on'/>\n      <address type='usb' bus='0' port='1'/>");
    const after = withoutDiscs(usb, ['/srv/isos/debian.iso']);
    expect(sources(usb).sdb).toBe('/srv/isos/debian.iso');
    expect(sources(after)).toEqual({ ...sources(VM), sdb: '' });
    expect(after).toContain("<target dev='sdb' bus='sata'/>");
    expect(after).not.toContain("type='usb'");
  });

  it('copes with a source that has something inside it', () => {
    const labelled = VM.replace("<source file='/srv/isos/debian.iso'/>", "<source file='/srv/isos/debian.iso'>\n<seclabel model='dac' relabel='no'/>\n</source>");
    expect(sources(withoutDiscs(labelled, ['/srv/isos/debian.iso'])).sdb).toBe('');
  });
});

describe('withEmptyDrive and withNoneEmptyOnUsb', () => {
  const usb = "<domain><devices>\n<disk type='file' device='cdrom'>\n<source file='/a.iso'/>\n<target dev='sdd' bus='usb'/>\n</disk>\n<disk type='file' device='cdrom'>\n<target dev='sde' bus='usb'/>\n</disk>\n</devices></domain>";
  const buses = (xml: string) => parseDomainDisks(xml).map((d) => [d.target, d.bus, d.source]);

  it('empties the one that is named', () => {
    expect(buses(withEmptyDrive(usb, 'sdd'))).toEqual([['sdd', 'sata', ''], ['sde', 'usb', '']]);
    expect(sources(withEmptyDrive(VM, 'sdb'))).toEqual({ ...sources(VM), sdb: '' });
    expect(withEmptyDrive(VM, 'vda')).toBe(VM);
  });

  it('puts those on USB that are empty already where QEMU takes them, and touches nothing else', () => {
    expect(buses(withNoneEmptyOnUsb(usb))).toEqual([['sdd', 'usb', '/a.iso'], ['sde', 'sata', '']]);
    expect(withNoneEmptyOnUsb(VM)).toBe(VM);
    expect(withNoneEmptyOnUsb(withEmptyDrive(VM, 'sdb'))).toBe(withEmptyDrive(VM, 'sdb'));
    const left = usb.replace("<target dev='sde'", "<source startupPolicy='optional'/>\n<target dev='sde'");
    expect(withNoneEmptyOnUsb(left)).toBe(withNoneEmptyOnUsb(usb));
    const http = usb.replace("<target dev='sde'", "<source protocol='http'><host name='a' port='80'/></source>\n<target dev='sde'");
    expect(withNoneEmptyOnUsb(http)).toBe(http);
  });

  it('has each where its name says, or else where nothing is', () => {
    const drive = (name: string, rest = "bus='usb'/>") => `<disk type='file' device='cdrom'><target dev='${name}' ${rest}</disk>`;
    const at = (...drives: string[]) => [...withNoneEmptyOnUsb(`<domain><devices>${drives.join('')}</devices></domain>`).matchAll(/controller=.(\d+). bus=.0. target=.0. unit=.(\d+)/g)].map(([, controller, unit]) => `${controller}:${unit}`);
    expect(at(drive('sda', "bus='usb' removable='on'/><address type='usb' bus='0' port='2'/>"))).toEqual(['0:0']);
    expect(at(drive('sdg'), drive('hdc'), drive('sdaa'))).toEqual(['1:0', '0:2', '4:2']);
    // libvirt refuses two in one place.
    expect(at(drive('sdc'), drive('hdc'), drive('sda'))).toEqual(['0:2', '0:0', '0:1']);
    expect(at(drive('sda', "bus='sata'/><address type='drive' controller='0' bus='0' target='0' unit='3'/>"), drive('sdd'))).toEqual(['0:3', '0:0']);
  });
});

describe('withBootOrder', () => {
  it('replaces both ways of saying it, and numbers disks only', () => {
    const after = withBootOrder(VM, ['sdb', 'vda']);
    expect(after).not.toContain('<boot dev=');
    expect(after.match(/<boot order=/g)).toHaveLength(2);
    expect(parseDomainDisks(after).filter((d) => d.bootOrder).map((d) => [d.target, d.bootOrder])).toEqual([['vda', 2], ['sdb', 1]]);
  });

  it('can be cleared', () => {
    expect(withBootOrder(withBootOrder(VM, ['vda']), [])).not.toContain('<boot ');
  });
});

describe('orderForOnce', () => {
  it('puts what was asked for first and the rest after it, without the seed or an empty drive', () => {
    expect(orderForOnce(parseDomainDisks(VM), 'cdrom', isSeed)).toEqual(['sdb', 'vda', 'vdb']);
    expect(orderForOnce(parseDomainDisks(VM), 'disk', isSeed)).toEqual(['vda', 'vdb', 'sdb']);
  });

  it('keeps the order the disks have among themselves', () => {
    expect(orderForOnce(parseDomainDisks(withBootOrder(VM, ['vdb', 'sdb', 'vda'])), 'cdrom', isSeed)).toEqual(['sdb', 'vdb', 'vda']);
  });

  it('says so when there is nothing to start from', () => {
    expect(orderForOnce(parseDomainDisks(withoutDiscs(VM, ['/srv/isos/debian.iso'])), 'cdrom', isSeed)).toBeNull();
  });
});

describe('withNoBootAddress', () => {
  const asLibvirtHasIt = (xml: string) => xml.replace(/"/g, "'");
  /** The files systemd makes of the VM's OEM strings in the guest. */
  const files = (xml: string) => [...xml.matchAll(/<entry>io\.systemd\.credential\.binary:network\.network\.([^=]+)=([^<]+)<\/entry>/g)]
    .map(([, name, text]) => [name, Buffer.from(text, 'base64').toString()]);

  // Ubuntu 26.04 asks for an address before cloud-init can rename a NIC, which it refuses from then on: a new VM on a
  // LAN with a DHCP server came up after two minutes, and not at the address it was given. Debian 13 and RHEL 10 would
  // take the file too, and may have nothing else for their network than one like it.
  it('gives Ubuntu cloud images, and no other guest, what their boot image has by itself, for when they run', () => {
    const [[name, text], ...others] = files(withNoBootAddress(VM));
    expect(others).toEqual([]);
    const DRACUT = ['[Match]', 'Kind=!*', 'Type=!loopback', '[Network]', 'DHCP=yes', '[DHCPv4]', 'ClientIdentifier=mac', 'RequestOptions=17', '[DHCPv6]', 'RequestOptions=59 60'];
    const lines = text.split('\n').filter((line) => line && !line.startsWith('#'));
    expect(lines.filter((line) => !DRACUT.includes(line))).toEqual(['Host=!localhost', 'KernelCommandLine=root=LABEL=cloudimg-rootfs', 'KeepConfiguration=no']);
    expect(lines.filter((line) => DRACUT.includes(line))).toEqual(DRACUT);
    expect(lines.slice(0, 3)).toEqual(['[Match]', 'Host=!localhost', 'KernelCommandLine=root=LABEL=cloudimg-rootfs']);
    expect(lines[lines.indexOf('KeepConfiguration=no') - 1]).toBe('DHCP=yes');
    // Whatever the guest has for a NIC itself counts for more.
    expect(['10-netplan-eth0', '20-wired', '99-dhcp', 'lan', name].sort().at(-1)).toBe(name);
  });

  // With the tables alone the guest sees none, and with the mode alone the VM doesn't start.
  it.each([['', VM], [', and no other <os> for the VM\'s own', VM.replace('  <os>', '  <metadata>\n    <x:host xmlns:x="urn:x"><os name="linux"/><os>linux</os></x:host>\n  </metadata>\n  <os firmware=\'efi\'>')]])(
    'has the tables in use, where there were none%s', (_what, vm) => {
      const out = withNoBootAddress(vm);
      expect(out).toMatch(/<sysinfo type="smbios">\s*<oemStrings>\s*<entry>[^<]+<\/entry>\s*<\/oemStrings>\s*<\/sysinfo>\s*<os[^>]*>\s*<type/);
      expect(out).toMatch(/<boot dev='hd'\/>\s*<smbios mode="sysinfo"\/>\s*<\/os>\s*<devices>/);
      expect(out.match(/<sysinfo\b|<smbios\b/g)).toHaveLength(2);
      expect(out.replace(/ {2}<sysinfo[\s\S]*<\/sysinfo>\n/, '').replace(/ *<smbios[^>]*>\n/, '')).toBe(vm);
    });

  it('is there once in a copy, and in the copy of that', () => {
    const source = asLibvirtHasIt(withNoBootAddress(VM));
    expect(withNoBootAddress(source)).toBe(source);
  });

  const withTables = (mode: string, held: string) => VM.replace('  <os>', `  <sysinfo type='smbios'>\n${held}  </sysinfo>\n  <os>`)
    .replace('  </os>', `${mode}  </os>`);
  const SERIAL = "    <system>\n      <entry name='serial'>A-17</entry>\n    </system>\n";
  const NOTE = '    <oemStrings>\n      <entry>for the licence</entry>\n    </oemStrings>\n';
  const USED = "    <smbios mode='sysinfo'/>\n";

  it.each([['a serial number', SERIAL], ['a string', NOTE], ['both', SERIAL + NOTE]])('keeps %s that somebody gave the VM', (_what, held) => {
    const out = withNoBootAddress(withTables(USED, held));
    expect(files(out)).toHaveLength(1);
    expect(out.match(/<sysinfo\b|<oemStrings>|<smbios\b/g)).toHaveLength(3);
    for (const line of held.trim().split('\n')) expect(out).toContain(line);
  });

  it("changes nothing in a VM that sees the host's own tables, or has some that aren't in use", () => {
    for (const vm of [VM.replace('  </os>', "    <smbios mode='host'/>\n  </os>"), withTables('', SERIAL), withTables("    <smbios mode='emulate'/>\n", SERIAL)]) {
      expect(withNoBootAddress(vm)).toBe(vm);
    }
  });
});

describe('withoutClaims', () => {
  const NEW = '9b3db5ff-2c6c-4588-9256-64fe25654997';
  const vm = (devices: string, top = '') => `<domain type='kvm'>\n  <name>a</name>\n${top}  <devices>\n${devices}\n  </devices>\n</domain>`;
  const on = (devices: string, top = '') => {
    const { xml, taps, ports } = withoutClaims(vm(devices, top), NEW);
    return { xml, taps, ports };
  };

  it('leaves a tap device its source has named, and says which', () => {
    const nic = (target: string, type = 'bridge') => `    <interface type='${type}'>\n      <source bridge='br0'/>\n      ${target}\n      <model type='virtio'/>\n    </interface>`;
    const copy = on([nic("<target dev='web0'/>"), nic("<target dev='vnet3'/>"), nic("<target dev='macvtap0'/>", 'direct'), nic("<target dev='mine' managed='no'/>", 'ethernet')].join('\n'));
    expect(copy.taps).toEqual(['web0']);
    expect(copy.xml.match(/<target\b[^>]*>/g)).toEqual(["<target dev='mine' managed='no'/>"]);
    // A disk's target is its name in the guest.
    const disk = "    <disk type='file' device='disk'>\n      <source file='/a'/>\n      <target dev='vda' bus='virtio'/>\n    </disk>";
    expect(on(disk)).toEqual({ xml: expect.stringContaining(disk), taps: [], ports: [] });
  });

  it('gives a serial port that listens, or is written to a file, a pty, and its console with it', () => {
    const port = (kind: string, source: string, type: string) => `    <${kind} type='${type}'>\n      ${source}\n      <target type='serial' port='0'/>\n    </${kind}>`;
    for (const [type, source, name] of [
      ['tcp', "<source mode='bind' host='127.0.0.1' service='4555' tls='no'/>\n      <protocol type='telnet'/>", '127.0.0.1:4555'],
      ['udp', "<source mode='bind' host='127.0.0.1' service='4555'/>\n      <source mode='connect' host='10.0.0.1' service='4556'/>", '127.0.0.1:4555'],
      ['unix', "<source mode='bind' path='/run/a&amp;b.sock'/>", '/run/a&b.sock'],
      ['unix', "<source mode='bind' path='/run/a.sock'>\n        <seclabel model='dac' relabel='no'/>\n      </source>", '/run/a.sock'],
      ['file', "<source path='/var/log/a.log'/>", '/var/log/a.log'],
      ['dev', "<source path='/dev/ttyS0'/>", '/dev/ttyS0'],
    ]) {
      const copy = on(['serial', 'console'].map((kind) => port(kind, source, type)).join('\n'));
      expect(copy.ports).toEqual([name]);
      expect(copy.xml).toBe(on(['serial', 'console'].map((kind) => port(kind, '', 'pty').replace(/ {6}\n/, '')).join('\n')).xml);
    }
  });

  it('takes the log file away from one that is a pty already', () => {
    const pty = "    <serial type='pty'>\n      <log file='/var/log/a.log' append='on'/>\n      <target port='0'/>\n    </serial>";
    expect(on(pty)).toEqual({ xml: on(pty.replace(/ *<log.*\n/, '')).xml, taps: [], ports: ['/var/log/a.log'] });
  });

  it('has libvirt make the socket of a channel, without a word', () => {
    const channel = "    <channel type='unix'>\n      <source mode='bind' path='/var/lib/libvirt/qemu/a.sock'/>\n      <target type='virtio' name='org.qemu.guest_agent.0'/>\n    </channel>";
    expect(on(channel)).toEqual({ xml: on(channel.replace(/ *<source.*\n/, '')).xml, taps: [], ports: [] });
  });

  it('leaves what two VMs can have as it is', () => {
    const both = ["    <serial type='tcp'>\n      <source mode='connect' host='10.0.0.1' service='4555'/>\n      <protocol type='raw'/>\n      <target port='0'/>\n    </serial>",
      "    <serial type='pty'>\n      <source path='/dev/pts/3'/>\n      <target port='1'/>\n    </serial>",
      "    <channel type='spicevmc'>\n      <target type='virtio' name='com.redhat.spice.0'/>\n    </channel>",
      "    <channel type='unix'>\n      <source mode='bind' path='/run/fwd.sock'/>\n      <target type='guestfwd' address='10.0.2.1' port='4600'/>\n    </channel>"].join('\n');
    expect(on(both)).toEqual({ xml: expect.stringContaining(both), taps: [], ports: [] });
  });

  it('has libvirt pick the ports and the socket of its display', () => {
    const shown = (graphics: string) => on(`    ${graphics}`).xml.split('\n').slice(3, -2).join('\n').trim();
    expect(shown("<graphics type='vnc' port='5977' autoport='no' websocket='5777' listen='127.0.0.1'/>")).toBe("<graphics type='vnc' port=\"-1\" autoport=\"yes\" websocket=\"-1\" listen='127.0.0.1'/>");
    expect(shown("<graphics type='vnc' socket='/run/a.sock'>\n      <listen type='socket' socket='/run/a.sock'/>\n    </graphics>")).toBe("<graphics autoport=\"yes\" type='vnc'>\n      <listen type='socket'/>\n    </graphics>");
  });

  it('leaves the copy what no other VM has any more, and says what there is to have', () => {
    const top = "  <title>Accounts</title>\n";
    const devices = ["    <interface type='bridge'>\n      <source bridge='br0'/>\n      <target dev='web0'/>\n    </interface>",
      "    <serial type='tcp'>\n      <source mode='bind' host='127.0.0.1' service='4555'/>\n      <protocol type='raw'/>\n      <target port='0'/>\n    </serial>",
      "    <serial type='pty'>\n      <log file='/var/log/a.log' append='on'/>\n      <target port='1'/>\n    </serial>",
      "    <graphics type='vnc' port='-1' autoport='yes' websocket='5777'/>",
      "    <vsock model='virtio'>\n      <cid auto='no' address='77'/>\n    </vsock>"].join('\n');
    const claims = ['tap web0', 'port 4555', '/var/log/a.log', 'port 5777', 'vsock 77', '<title>Accounts</title>'];
    const alone = withoutClaims(vm(devices, top), NEW, () => false);
    expect({ ...alone, xml: alone.xml.replace('port="-1" autoport="yes"', "port='-1' autoport='yes'") }).toEqual({ xml: vm(devices, top), taps: [], ports: [], claims: expect.arrayContaining(claims) });
    expect(alone.claims).toHaveLength(claims.length);
    // Only what somebody has.
    const beside = withoutClaims(vm(devices, top), NEW, (claim) => claim === 'port 4555');
    expect(beside).toMatchObject({ taps: [], ports: ['127.0.0.1:4555'] });
    expect(beside.xml).toContain("<target dev='web0'/>");
    expect(beside.xml).not.toContain('4555');
  });

  it('gives its guest another number on vsock, and tells it that it is another machine', () => {
    const copy = on("    <vsock model='virtio'>\n      <cid auto='no' address='77'/>\n    </vsock>", "  <genid>43dc0cf8-809b-4adb-9bea-a9abb5f3d90e</genid>\n  <title>Accounts</title>\n  <metadata>\n    <app:title>Accounts</app:title>\n  </metadata>\n  <sysinfo type='smbios'>\n    <system>\n      <entry name='serial'>7</entry>\n      <entry name='uuid'>3633a961-f385-4494-8df1-237787710c4f</entry>\n    </system>\n  </sysinfo>\n").xml;
    expect(copy).toContain('<cid auto="yes"/>');
    expect(copy).toContain(`<entry name='uuid'>${NEW}</entry>`);
    expect(copy).toMatch(/<genid>(?!43dc0cf8)[0-9a-f-]{36}<\/genid>/);
    expect(copy.match(/<[a-z:]*title>/g)).toEqual(['<app:title>']);
  });
});
