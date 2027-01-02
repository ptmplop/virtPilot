import { describe, it, expect } from 'vitest';
import { parseDomainDisks, unescapeXml, volumeAt, whatItIs } from './domainDisks.js';

const RUNNING = `<domain type='kvm' id='3'>
  <devices>
    <emulator>/usr/bin/qemu-system-x86_64</emulator>
    <disk type='file' device='disk'>
      <driver name='qemu' type='qcow2' cache='none' io='native' discard='unmap'/>
      <source file='/mnt/my san/vms/u/u-vda-one.qcow2' index='3'/>
      <backingStore type='file' index='4'>
        <format type='qcow2'/>
        <source file='/mnt/my san/vms/u/disk.qcow2'/>
        <backingStore type='file' index='5'>
          <format type='qcow2'/>
          <source file='/var/lib/virtpilot/templates/debian-13.qcow2'/>
          <backingStore/>
        </backingStore>
      </backingStore>
      <target dev='vda' bus='virtio'/>
      <boot order='2'/>
      <alias name='virtio-disk0'/>
    </disk>
    <disk type='file' device='cdrom'>
      <driver name='qemu' type='raw'/>
      <source file='/srv/isos/bob&apos;s &amp; co.iso' index='2'/>
      <backingStore/>
      <target dev='sda' bus='sata'/>
      <readonly/>
      <boot order='1'/>
    </disk>
    <disk type='file' device='cdrom'>
      <driver name='qemu'/>
      <target dev='sdb' bus='sata'/>
      <readonly/>
    </disk>
    <disk type='block' device='disk'>
      <source dev='/dev/mapper/mpatha'/>
      <target dev='vdb' bus='virtio'/>
    </disk>
    <disk type='network' device='disk'>
      <source protocol='rbd' name='pool/image'><host name='ceph1' port='6789'/></source>
      <target dev='vdc' bus='virtio'/>
    </disk>
    <disk type='file' device='floppy'>
      <target dev='fda' bus='fdc'/>
    </disk>
  </devices>
</domain>`;

describe('parseDomainDisks', () => {
  const disks = parseDomainDisks(RUNNING);
  const at = (target: string) => disks.find((d) => d.target === target)!;

  it('keeps the domain\'s order and leaves floppies out', () => {
    expect(disks.map((d) => d.target)).toEqual(['vda', 'sda', 'sdb', 'vdb', 'vdc']);
  });

  it('reads a path with spaces, and the layers under it apart from it', () => {
    expect(at('vda')).toMatchObject({
      device: 'disk', bus: 'virtio', bootOrder: 2, source: '/mnt/my san/vms/u/u-vda-one.qcow2',
      under: ['/mnt/my san/vms/u/disk.qcow2', '/var/lib/virtpilot/templates/debian-13.qcow2'],
    });
  });

  it('gives a path as it is on disk, not as XML writes it', () => {
    expect(at('sda').source).toBe("/srv/isos/bob's & co.iso");
  });

  it('knows an empty drive', () => {
    expect(at('sdb')).toMatchObject({ device: 'cdrom', source: '', under: [] });
  });

  it('says what kind of source one is', () => {
    expect(at('vdb')).toMatchObject({ sourceType: 'block', source: '/dev/mapper/mpatha' });
    expect(at('vdc')).toMatchObject({ sourceType: 'network', source: 'rbd:pool/image' });
    expect([at('vdb'), at('vdc')].map(whatItIs)).toEqual(['vdb (the device /dev/mapper/mpatha)', 'vdc (on a server)']);
  });

  it('names a volume by its pool', () => {
    const [disk] = parseDomainDisks(`<disk type='volume' device='disk'><driver name='qemu' type='qcow2'/><source pool='default' volume='web 1.qcow2' index='1'/><target dev='vda' bus='virtio'/></disk>`);
    expect(disk).toMatchObject({ sourceType: 'volume', source: 'default/web 1.qcow2', format: 'qcow2' });
  });

  it('knows a disc that libvirt starts without', () => {
    const [drive] = parseDomainDisks(`<disk type='file' device='cdrom'><source file='/srv/x.iso' startupPolicy='optional'/><target dev='sda' bus='sata'/></disk>`);
    expect(drive).toMatchObject({ source: '/srv/x.iso', optional: true });
    expect(at('sda').optional).toBeUndefined();
  });

  it('never takes the far end of a copy job for the disk', () => {
    const [disk] = parseDomainDisks(`<disk type='file' device='disk'><source file='/a.qcow2'/><backingStore/>
      <mirror type='file' job='copy'><source file='/b.qcow2'/></mirror><target dev='vda' bus='virtio'/></disk>`);
    expect(disk).toMatchObject({ source: '/a.qcow2', under: [] });
    expect(disk.merging).toBeUndefined();
  });

  it('knows a disk that is being merged into the image under it', () => {
    const disk = `<disk type='file' device='disk'><driver name='qemu' type='qcow2'/><source file='/u-vda-one.qcow2' index='3'/>
      <backingStore type='file' index='1'><format type='qcow2'/><source file='/disk.qcow2'/><backingStore/></backingStore>
      <mirror type='file' job='active-commit' ready='yes'><format type='qcow2'/><source file='/disk.qcow2' index='1'/></mirror><target dev='vda' bus='virtio'/></disk>`;
    expect(parseDomainDisks(disk)[0]).toMatchObject({ source: '/u-vda-one.qcow2', under: ['/disk.qcow2'], merging: 'copied' });
    expect(parseDomainDisks(disk.replace(" ready='yes'", ''))[0].merging).toBe('copying');
  });

  it('finds none in a domain without any', () => {
    expect(parseDomainDisks('<domain><devices/></domain>')).toEqual([]);
  });
});

describe('volumeAt', () => {
  const [disk] = parseDomainDisks("<disk type='volume' device='disk'><driver name='qemu' type='raw'/><source pool='ssd' volume='web'/><target dev='vda' bus='virtio'/></disk>");
  const as = (found: string) => { const { source, sourceType } = volumeAt(disk, found); return [sourceType, source]; };

  it('has the name that another VM can have the same disk by', () => {
    expect(as('/srv/pool/web.qcow2')).toEqual(['file', '/srv/pool/web.qcow2']);
    expect(as('/dev/vg0/web')).toEqual(['block', '/dev/vg0/web']);
    const [ceph] = parseDomainDisks("<disk type='network' device='disk'><driver name='qemu' type='raw'/><source protocol='rbd' name='libvirt/web'><host name='10.0.0.5'/></source><target dev='vda' bus='virtio'/></disk>");
    expect(as('libvirt/web')).toEqual([ceph.sourceType, ceph.source]);
  });

  it('leaves it as it is where libvirt has no such name, or none at all', () => {
    for (const found of ['', 'gluster://10.0.0.5/vol/web', 'ip-10.0.0.5:3260-iscsi-iqn.2026-01.a:b-lun-1']) expect(as(found)).toEqual(['volume', 'ssd/web']);
  });
});

describe('unescapeXml', () => {
  it('undoes each entity once', () => {
    expect(unescapeXml('a&amp;lt;b &#39;&#x27;')).toBe("a&lt;b ''");
  });
});
