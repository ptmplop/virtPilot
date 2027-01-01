import { describe, it, expect } from 'vitest';
import { orderForOnce, withNoBootAddress, withBootOrder, withDiskSource, withEmptyDrive, withNoneEmptyOnUsb, withoutDiscs } from './domainEdits.js';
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
