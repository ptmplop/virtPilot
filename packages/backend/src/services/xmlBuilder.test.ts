import { describe, it, expect } from 'vitest';
import { buildDomainXml, buildInterfaceXml, generateMac } from './xmlBuilder.js';

const base = {
  uuid: '3633a961-f385-4494-8df1-237787710c4f',
  name: 'qa-vm',
  cpus: 2,
  memoryMb: 1024,
  diskPath: '/var/lib/virtpilot/vms/x/disk.qcow2',
  cloudInitIsoPath: '/var/lib/virtpilot/cloud-init/x-seed.iso',
  nics: [{ bridge: 'vp0', mac: '52:54:00:ab:cd:ef', model: 'virtio' }],
  // Pin so output doesn't depend on whether the test box has /dev/kvm.
  useKvm: false,
};

describe('buildDomainXml', () => {
  it('emits the identity and devices it was given', () => {
    const xml = buildDomainXml(base);
    expect(xml).toContain('<name>qa-vm</name>');
    expect(xml).toContain(`<uuid>${base.uuid}</uuid>`);
    expect(xml).toContain('<vcpu placement="static">2</vcpu>');
    expect(xml).toContain('<memory unit="KiB">1048576</memory>');
    expect(xml).toContain(`<source file="${base.diskPath}"/>`);
    expect(xml).toContain('<mac address="52:54:00:ab:cd:ef"/>');
    expect(xml).toContain('<source bridge="vp0"/>');
    expect(xml).toContain('<domain type="qemu">');
  });

  // cloud-init gives the NICs their names, and some guests are quicker. `withNoBootAddress` has the details.
  it("has the guest's boot image let go of its address, unless it is installed from an ISO", () => {
    expect(buildDomainXml(base).match(/network\.zzzz-virtpilot=/g)).toHaveLength(1);
    expect(buildDomainXml({ ...base, cloudInitIsoPath: undefined, installIsoPath: '/iso/a.iso' })).not.toMatch(/sysinfo|smbios/);
  });

  // 2.6.0: nicModel reached the generated XML unescaped, so a crafted value
  // could close the attribute and append devices — an extra <disk> pointing at
  // a host block device, say — into a domain that virsh define then persisted.
  it('escapes a NIC model that tries to break out of its attribute', () => {
    const xml = buildDomainXml({
      ...base,
      nics: [{
        bridge: 'vp0',
        mac: '52:54:00:ab:cd:ef',
        model: 'virtio"/><disk type="block" device="disk"><source dev="/dev/sda"/></disk><model type="virtio',
      }],
    });
    expect(xml).not.toContain('<source dev="/dev/sda"/>');
    expect(xml).toContain('&quot;');
    // Exactly the disks the builder is supposed to emit: one disk, the seed on two buses, and an empty drive.
    expect(xml.match(/<disk /g)).toHaveLength(4);
  });

  it('escapes a bridge name and a disk path containing XML metacharacters', () => {
    const xml = buildDomainXml({
      ...base,
      diskPath: '/mnt/a&b/disk.qcow2',
      nics: [{ bridge: 'vp0"/><x/>', mac: '52:54:00:ab:cd:ef' }],
    });
    expect(xml).toContain('/mnt/a&amp;b/disk.qcow2');
    expect(xml).not.toContain('<x/>');
  });

  it('escapes the VM name', () => {
    const xml = buildDomainXml({ ...base, name: 'vm</name><name>evil' });
    expect(xml).toContain('&lt;/name&gt;');
    expect(xml.match(/<name>/g)).toHaveLength(1);
  });

  // Callers only truthiness-check these, so a NaN could reach the sink and be
  // spliced into XML that virsh define persists.
  it('coerces a non-finite cpu or memory rather than emitting NaN', () => {
    const xml = buildDomainXml({ ...base, cpus: NaN as unknown as number, memoryMb: NaN as unknown as number });
    expect(xml).not.toContain('NaN');
    expect(xml).toContain('<vcpu placement="static">1</vcpu>');
  });

  it('attaches the install ISO and a cdrom boot entry for an ISO install', () => {
    const xml = buildDomainXml({
      ...base,
      cloudInitIsoPath: undefined,
      installIsoPath: '/var/lib/virtpilot/isos/qa.iso',
    });
    expect(xml).toContain('<source file="/var/lib/virtpilot/isos/qa.iso"/>');
    expect(xml).toContain('<boot dev="cdrom"/>');
    expect(xml).not.toContain('scsi');
  });

  it('has its seed on SATA and on virtio-scsi, as not every guest sees the same one in time', () => {
    const xml = buildDomainXml(base);
    const drives = [...xml.matchAll(/<disk type="file" device="cdrom">([\s\S]*?)<\/disk>/g)].map((drive) => drive[1]!);
    expect(drives.map((drive) => [drive.match(/<target (.*)\/>/)![1], drive.includes(base.cloudInitIsoPath)])).toEqual([
      ['dev="sda" bus="sata"', true], ['dev="sdb" bus="sata"', false], ['dev="sdc" bus="scsi"', true],
    ]);
    // Without a model, libvirt takes one that few guests have a driver for.
    expect(xml).toContain('<controller type="scsi" index="0" model="virtio-scsi"/>');
  });

  it('includes the guest-agent channel every VM relies on', () => {
    expect(buildDomainXml(base)).toContain('org.qemu.guest_agent.0');
  });

  it('adds a TPM only when asked', () => {
    expect(buildDomainXml(base)).not.toContain('<tpm');
    expect(buildDomainXml({ ...base, vtpm: true })).toContain('<tpm model="tpm-tis">');
  });
});

describe('generateMac', () => {
  it('uses the QEMU OUI and is well-formed', () => {
    for (let i = 0; i < 50; i++) {
      const mac = generateMac();
      expect(mac).toMatch(/^52:54:00:[0-9a-f]{2}:[0-9a-f]{2}:[0-9a-f]{2}$/);
    }
  });

  it('does not collide across a reasonable sample', () => {
    const seen = new Set(Array.from({ length: 500 }, () => generateMac()));
    // 24 bits of entropy: a handful of collisions in 500 would be unremarkable,
    // but anything close to a constant generator would not be.
    expect(seen.size).toBeGreaterThan(490);
  });

  // A guest's virtio driver reads this as host_mtu, so it needs no configuration
  // to fit a VXLAN. Without it, ping works and anything bigger hangs.
  it('gives a virtio NIC its network\'s MTU', () => {
    const xml = buildDomainXml({ ...base, nics: [{ bridge: 'vp1', mac: '52:54:00:ab:cd:ef', model: 'virtio', mtu: 1450 }] });
    expect(xml).toContain('<mtu size="1450"/>');
  });

  it('leaves the MTU out for other models, which libvirt refuses it on', () => {
    const xml = buildDomainXml({ ...base, nics: [{ bridge: 'vp1', mac: '52:54:00:ab:cd:ef', model: 'e1000e', mtu: 1450 }] });
    expect(xml).not.toContain('<mtu');
  });

  it('says nothing about MTU on a network with none set', () => {
    expect(buildDomainXml(base)).not.toContain('<mtu');
  });
});

describe('buildInterfaceXml', () => {
  it('is the same NIC the domain builder writes, for a live attach', () => {
    const nic = { bridge: 'vp1', mac: '52:54:00:ab:cd:ef', model: 'virtio', mtu: 1450 };
    const xml = buildInterfaceXml(nic);
    expect(xml).toContain('<source bridge="vp1"/>');
    expect(xml).toContain('<mtu size="1450"/>');
    expect(buildDomainXml({ ...base, nics: [nic] })).toContain(xml);
  });

  it('escapes what it is given', () => {
    expect(buildInterfaceXml({ bridge: 'x"/><evil', mac: '52:54:00:ab:cd:ef' })).not.toContain('<evil');
  });
});
