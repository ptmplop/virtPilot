import { describe, it, expect } from 'vitest';
import { parseDomainDisks } from '../lib/domainDisks.js';
import { deriveDomainXml, toHostname } from './vmDeriveService.js';
import { parseInterfacesFromXml } from './vmService.js';

// A realistic inactive dump: UEFI with NVRAM, two disks, a cloud-init seed on
// sda, a shared ISO on sdb, a NIC, and the seclabel/backingStore/alias cruft
// libvirt accumulates.
const SOURCE_XML = `<domain type='kvm'>
  <name>qa-src</name>
  <uuid>3633a961-f385-4494-8df1-237787710c4f</uuid>
  <os>
    <type arch='x86_64' machine='q35'>hvm</type>
    <loader readonly='yes' type='pflash'>/usr/share/OVMF/OVMF_CODE_4M.fd</loader>
    <nvram template='/usr/share/OVMF/OVMF_VARS_4M.fd'>/var/lib/virtpilot/vms/3633a961-f385-4494-8df1-237787710c4f/3633a961-f385-4494-8df1-237787710c4f-nvram.fd</nvram>
  </os>
  <devices>
    <disk type='file' device='disk'>
      <source file='/var/lib/virtpilot/vms/3633a961-f385-4494-8df1-237787710c4f/disk.qcow2'/>
      <backingStore type='file'>
        <source file='/var/lib/virtpilot/templates/alpine-3.21.qcow2'/>
      </backingStore>
      <target dev='vda' bus='virtio'/>
      <alias name='virtio-disk0'/>
    </disk>
    <disk type='file' device='disk'>
      <source file='/var/lib/virtpilot/vms/3633a961-f385-4494-8df1-237787710c4f/extra-disk-1.qcow2'/>
      <target dev='vdb' bus='virtio'/>
    </disk>
    <disk type='file' device='cdrom'>
      <source file='/var/lib/virtpilot/cloud-init/3633a961-f385-4494-8df1-237787710c4f-seed.iso'/>
      <target dev='sda' bus='sata'/>
      <readonly/>
    </disk>
    <disk type='file' device='cdrom'>
      <source file='/var/lib/virtpilot/isos/tools.iso'/>
      <target dev='sdb' bus='sata'/>
      <readonly/>
    </disk>
    <interface type='bridge'>
      <mac address='52:54:00:aa:bb:cc'/>
      <source bridge='vp0'/>
      <target dev='vnet3'/>
      <model type='virtio'/>
    </interface>
    <graphics type='vnc' port='5901' autoport='no' listen='127.0.0.1'/>
    <seclabel type='dynamic' model='apparmor' relabel='yes'>
      <label>libvirt-3633a961</label>
    </seclabel>
  </devices>
</domain>`;

const NEW_UUID = '9b3db5ff-2c6c-4588-9256-64fe25654997';

function derive(over: Partial<Parameters<typeof deriveDomainXml>[0]> = {}) {
  return deriveDomainXml({
    sourceXml: SOURCE_XML,
    newUuid: NEW_UUID,
    newName: 'qa-clone',
    diskPathByTarget: new Map([
      ['vda', `/var/lib/virtpilot/vms/${NEW_UUID}/disk.qcow2`],
      ['vdb', `/var/lib/virtpilot/vms/${NEW_UUID}/extra-disk-1.qcow2`],
    ]),
    nicMacs: [{ oldMac: '52:54:00:aa:bb:cc', newMac: '52:54:00:11:22:33' }],
    nvramPath: `/var/lib/virtpilot/vms/${NEW_UUID}/${NEW_UUID}-nvram.fd`,
    cloudInitIsoPath: `/var/lib/virtpilot/cloud-init/${NEW_UUID}-seed.iso`,
    ...over,
  });
}

describe('deriveDomainXml', () => {
  // cloud-init has NICs to name in a copy as in a new VM, and the source can be from before that was seen to.
  it("has a copy's boot image let go of its address where the copy has a seed, and once in the copy of a copy", () => {
    const told = (xml: string) => xml.match(/network\.zzzz-virtpilot=/g) ?? [];
    expect(told(derive())).toHaveLength(1);
    expect(told(derive({ sourceXml: derive() }))).toHaveLength(1);
    expect(derive({ cloudInitIsoPath: null })).not.toMatch(/sysinfo|smbios/);
  });

  // The single assertion that matters most: nothing may still point at the
  // machine we copied from, or the two VMs fight over the same files.
  it('leaves no reference to the source VM anywhere', () => {
    expect(derive()).not.toContain('3633a961-f385-4494-8df1-237787710c4f');
  });

  it('re-keys name and uuid', () => {
    const xml = derive();
    expect(xml).toContain('<name>qa-clone</name>');
    expect(xml).toContain(`<uuid>${NEW_UUID}</uuid>`);
    expect(xml.match(/<name>/g)).toHaveLength(1);
  });

  it('repoints every data disk at the new VM, by target', () => {
    const xml = derive();
    expect(xml).toContain(`<source file="/var/lib/virtpilot/vms/${NEW_UUID}/disk.qcow2"/>`);
    expect(xml).toContain(`<source file="/var/lib/virtpilot/vms/${NEW_UUID}/extra-disk-1.qcow2"/>`);
  });

  // Two running VMs on one block device ruin its file system.
  it('leaves out a disk that was not copied, whatever kind it is', () => {
    const shared = SOURCE_XML.replace('<interface', `<disk type='block' device='disk'>
      <driver name='qemu' type='raw'/>
      <source dev='/dev/vg0/data'/>
      <target dev='vdc' bus='virtio'/>
    </disk>
    <interface`);
    const xml = derive({ sourceXml: shared, diskPathByTarget: new Map([['vda', '/new/disk.qcow2']]) });
    expect(xml).not.toContain('/dev/vg0/data');
    expect(xml).not.toContain("dev='vdb'");
    expect(xml).toContain("dev='vda'");
    expect(xml).toContain("dev='sdb'");
    expect(xml.match(/<disk\b/g)).toHaveLength(3);
  });

  it('says a copy is a qcow2, as every copy is, and no more about it than that', () => {
    const raw = SOURCE_XML.replace("<disk type='file' device='disk'>\n", "<disk type='file' device='disk'>\n      <driver name='qemu' type='raw' cache='none' io='native'/>\n");
    expect(derive({ sourceXml: raw })).toContain("<driver name='qemu' type='qcow2' cache='none' io='native'/>");
  });

  it('gives the NIC a fresh MAC and drops the host tap device name', () => {
    const xml = derive();
    expect(xml).toContain('<mac address="52:54:00:11:22:33"/>');
    expect(xml).not.toContain('52:54:00:aa:bb:cc');
    // Two domains both claiming vnet3 collide at start time.
    expect(xml).not.toContain('vnet3');
  });

  // 2.15.0: a clone kept the original's <hostdev>s, so two VMs claimed one GPU
  // and whichever started second failed (or, for USB, quietly took the device).
  it('leaves passed-through devices with the original', () => {
    const withDevices = SOURCE_XML.replace('</devices>', `<hostdev mode='subsystem' type='pci' managed='yes'>
      <source><address domain='0x0000' bus='0x3b' slot='0x00' function='0x0'/></source>
    </hostdev>
    <hostdev mode='subsystem' type='usb' managed='yes'>
      <source><vendor id='0x1050'/><product id='0x0407'/></source>
    </hostdev>
  </devices>`);
    const xml = derive({ sourceXml: withDevices });
    expect(xml).not.toContain('<hostdev');
    expect(xml).toContain('</devices>');
  });

  it('moves NVRAM to the new VM so UEFI vars are not shared', () => {
    expect(derive()).toContain(`<nvram template='/usr/share/OVMF/OVMF_VARS_4M.fd'>/var/lib/virtpilot/vms/${NEW_UUID}/${NEW_UUID}-nvram.fd</nvram>`);
  });

  it('frees the VNC port so both VMs can run at once', () => {
    const xml = derive();
    expect(xml).toContain('port="-1"');
    expect(xml).toContain('autoport="yes"');
    expect(xml).not.toContain("port='5901'");
  });

  it('swaps the inherited cloud-init seed for the new VM own', () => {
    const xml = derive();
    expect(xml).toContain(`<source file="/var/lib/virtpilot/cloud-init/${NEW_UUID}-seed.iso"/>`);
  });

  it('ejects the inherited seed when no new one was generated', () => {
    const xml = derive({ cloudInitIsoPath: null });
    expect(xml).not.toContain('seed.iso');
  });

  it('does so on both buses, and takes away the drive that only the seed was in', () => {
    const seed = SOURCE_XML.match(/ *<disk type='file' device='cdrom'>\s*<source file='[^']*-seed\.iso'\/>[\s\S]*?<\/disk>\n/)![0];
    const sourceXml = SOURCE_XML.replace(seed, `${seed}${seed.replace("dev='sda' bus='sata'", "dev='sdc' bus='scsi'")}    <controller type='scsi' index='0' model='virtio-scsi'/>\n`);
    expect(derive({ sourceXml }).match(new RegExp(`cloud-init/${NEW_UUID}-seed\\.iso`, 'g'))).toHaveLength(2);
    const without = derive({ sourceXml, cloudInitIsoPath: null });
    expect(without).not.toContain('seed.iso');
    expect(without).toContain("dev='sda' bus='sata'");
    expect(without).not.toContain('sdc');
  });

  // Up to 2.18.4 a clone went without its seed then, and came up as its source.
  it('finds a drive for the seed where the source has none in: ejected, or a copy without one', () => {
    const own = `<source file="/var/lib/virtpilot/cloud-init/${NEW_UUID}-seed.iso"/>`;
    const empty = SOURCE_XML.replace(/ *<source file='[^']*-seed\.iso'\/>\n/, '');
    expect(empty).not.toContain('seed.iso');
    const xml = derive({ sourceXml: empty });
    expect(xml).toMatch(new RegExp(`${own.replace(/[.]/g, '\\.')}\\s*<target dev='sda' bus='sata'/>`));
    expect(xml.match(/seed\.iso/g)).toHaveLength(1);
    // Every drive has somebody's disc in it.
    const full = derive({ sourceXml: SOURCE_XML.replace(/[^/']*-seed\.iso/, 'other.iso') });
    expect(full).toContain('/other.iso');
    expect(full).toContain('/tools.iso');
    expect(full).toContain(`${own}\n      <target dev="sdc" bus="sata"/>`);
  });

  it('puts it on virtio-scsi too, once, where the source has that', () => {
    const scsi = SOURCE_XML.replace('<interface', "<controller type='scsi' index='0' model='virtio-scsi'/>\n    <interface");
    const drives = (xml: string) => [...xml.matchAll(/<disk\b[^>]*device=['"]cdrom['"]>[\s\S]*?<\/disk>/g)].filter(([d]) => d.includes('seed.iso')).map(([d]) => d.match(/bus=['"](\w+)['"]/)![1]);
    const once = derive({ sourceXml: scsi });
    expect(drives(once)).toEqual(['sata', 'scsi']);
    // And in a copy of that copy.
    expect(drives(derive({ sourceXml: once }))).toEqual(['sata', 'scsi']);
    expect(drives(derive())).toEqual(['sata']);
  });

  it('puts it where the source had its own, whatever the drive', () => {
    const usb = SOURCE_XML.replace("<target dev='sda' bus='sata'/>", "<target dev='sda' bus='usb'/>");
    const xml = derive({ sourceXml: usb });
    expect(xml).toMatch(new RegExp(`cloud-init/${NEW_UUID}-seed\\.iso"/>\\s*<target dev='sda' bus='usb'/>`));
    expect(xml.match(/seed\.iso/g)).toHaveLength(1);
    // libvirt takes no empty drive on USB, so that one goes.
    expect(derive({ sourceXml: usb, cloudInitIsoPath: null })).not.toContain("bus='usb'");
  });

  it('uses the drives that are there, and no place that an address written by hand has taken', () => {
    const controller = "<controller type='scsi' index='0' model='virtio-scsi'/>\n    <interface";
    const places = (xml: string) => parseDomainDisks(xml).filter((d) => d.device === 'cdrom').map((d) => `${d.target} ${d.bus} ${d.source.endsWith('seed.iso') ? 'seed' : d.source ? 'disc' : 'empty'}`);
    // The seed ejected from both of its drives.
    const ejected = SOURCE_XML.replace(/ *<source file='[^']*-seed\.iso'\/>\n/, '').replace('<interface', `<disk type='file' device='cdrom'>\n      <target dev='sdc' bus='scsi'/>\n      <readonly/>\n    </disk>\n    ${controller}`);
    expect(places(derive({ sourceXml: ejected }))).toEqual(['sda sata seed', 'sdb sata disc', 'sdc scsi seed']);
    // `sdc` would be the third on its controller, and `sdd` is there.
    const byHand = SOURCE_XML.replace('<interface', `<disk type='file' device='disk'>\n      <source file='/srv/data.qcow2'/>\n      <target dev='sdd' bus='scsi'/>\n      <address type='drive' controller='0' bus='0' target='0' unit='2'/>\n    </disk>\n    ${controller}`);
    expect(places(derive({ sourceXml: byHand, diskPathByTarget: new Map([['vda', '/new/disk.qcow2'], ['sdd', '/new/data.qcow2']]) }))).toEqual(['sda sata seed', 'sdb sata disc', 'sde scsi seed']);
  });

  it("takes the place of another host's seed, which is in a folder this one does not have", () => {
    const xml = derive({ sourceXml: SOURCE_XML.replace('/var/lib/virtpilot/cloud-init/', '/srv/old-host/cloud-init/') });
    expect(xml).not.toContain('old-host');
    expect(xml).toContain(`cloud-init/${NEW_UUID}-seed.iso`);
  });

  // A shared ISO in a storage dir is read-only and safe for both VMs, so the
  // operator's setup is preserved rather than silently ejected.
  it('keeps a shared ISO attached', () => {
    expect(derive()).toContain('<source file=\'/var/lib/virtpilot/isos/tools.iso\'/>');
  });

  it('strips cached backing chains and security labels libvirt will regenerate', () => {
    const xml = derive();
    expect(xml).not.toContain('<backingStore');
    expect(xml).not.toContain('<seclabel');
    expect(xml).not.toContain('<alias');
  });

  it('escapes a hostile new name', () => {
    const xml = derive({ newName: 'x</name><name>evil' });
    expect(xml).toContain('&lt;/name&gt;');
    expect(xml.match(/<name>/g)).toHaveLength(1);
  });

  it('is idempotent enough to re-derive from its own output', () => {
    const once = derive();
    const twice = deriveDomainXml({
      sourceXml: once,
      newUuid: NEW_UUID,
      newName: 'qa-clone',
      diskPathByTarget: new Map(),
      nicMacs: [],
      cloudInitIsoPath: null,
    });
    expect(twice).toContain('<name>qa-clone</name>');
    expect(twice.match(/<uuid>/g)).toHaveLength(1);
  });
});

describe('toHostname', () => {
  it('passes a valid hostname through', () => {
    expect(toHostname('web01')).toBe('web01');
    expect(toHostname('web.example.com')).toBe('web.example.com');
  });

  // VM names allow characters hostnames do not, and cloud-init rejects a bad
  // one outright — so cloning `web_01` must not fail on a technicality.
  it('coerces characters a hostname cannot carry', () => {
    expect(toHostname('web_01')).toBe('web-01');
    expect(toHostname('_build01')).toBe('build01');
    expect(toHostname('vm--name--')).toBe('vm--name');
  });

  it('falls back rather than returning something empty', () => {
    expect(toHostname('___')).toBe('vm');
    expect(toHostname('...')).toBe('vm');
  });

  it('bounds each label to 63 characters', () => {
    expect(toHostname('a'.repeat(100)).length).toBe(63);
  });
});

describe('a NIC list read apart from the XML', () => {
  it('cannot leave a clone with the MACs of its source: each one in the XML has a new one', () => {
    const nicMacs = parseInterfacesFromXml(SOURCE_XML).map((n, i) => ({ oldMac: n.mac, newMac: `52:54:00:ff:ff:0${i}` }));
    expect(nicMacs.length).toBeGreaterThan(0);
    const out = deriveDomainXml({ sourceXml: SOURCE_XML, newUuid: 'u', newName: 'n', diskPathByTarget: new Map(), nicMacs, cloudInitIsoPath: null });
    for (const { oldMac, newMac } of nicMacs) {
      expect(out).not.toContain(oldMac);
      expect(out).toContain(newMac);
    }
  });
});
