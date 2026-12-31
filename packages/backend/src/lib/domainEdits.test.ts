import { describe, it, expect } from 'vitest';
import { orderForOnce, withBootOrder, withDiskSource, withoutDiscs } from './domainEdits.js';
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

  it('copes with a source that has something inside it', () => {
    const labelled = VM.replace("<source file='/srv/isos/debian.iso'/>", "<source file='/srv/isos/debian.iso'>\n<seclabel model='dac' relabel='no'/>\n</source>");
    expect(sources(withoutDiscs(labelled, ['/srv/isos/debian.iso'])).sdb).toBe('');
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
