import { describe, it, expect } from 'vitest';
import type { DomainDisk } from '../lib/domainDisks.js';
import { callsFor, driveForDisc, mergeDiskDefinitions, pauseInWords, planCopy } from './vmDisks.js';

const disk = (target: string, source: string, over: Partial<DomainDisk> = {}): DomainDisk =>
  ({ target, source, device: 'disk', bus: 'virtio', sourceType: 'file', format: 'qcow2', under: [], xml: '', ...over });
const cd = (target: string, source = '') => disk(target, source, { device: 'cdrom', bus: 'sata', format: 'raw' });
const vda = disk('vda', '/vms/x/disk.qcow2', { bootOrder: 1 });
const vdb = disk('vdb', '/vms/x/extra-disk-1.qcow2');

describe('mergeDiskDefinitions', () => {
  it('goes by the saved definition of a VM that is off', () => {
    expect(mergeDiskDefinitions({ live: false, now: [], saved: [vda, cd('sda')], others: [] })).toEqual([vda, cd('sda')]);
  });

  it('marks a disk that goes at the next stop, and one that comes at the next start', () => {
    const rows = mergeDiskDefinitions({ live: true, now: [vda, vdb], saved: [vda, disk('vdc', '/vms/x/c.qcow2')], others: [] });
    expect(rows.map(({ target, onlyIn }) => [target, onlyIn])).toEqual([['vda', undefined], ['vdb', 'live'], ['vdc', 'saved']]);
  });

  it('shows the saved boot order, not that of a run started with "boot once"', () => {
    const now = [{ ...vda, bootOrder: 2 }, { ...cd('sdb', '/isos/a.iso'), bootOrder: 1 }];
    const rows = mergeDiskDefinitions({ live: true, now, saved: [vda, cd('sdb', '/isos/a.iso')], others: [] });
    expect(rows.map((row) => row.bootOrder)).toEqual([1, undefined]);
  });
});

describe('driveForDisc', () => {
  const seed = '/var/lib/virtpilot/cloud-init/0a1b2c3d-0000-4000-8000-000000000001-seed.iso';

  it('is sdb in a VM made here, whatever is in it and beside it', () => {
    expect(driveForDisc([cd('sda', seed), vda, cd('sdb'), cd('sdc', seed)])).toBe('sdb');
    expect(driveForDisc([cd('sda'), vda, cd('sdb', '/isos/a.iso')])).toBe('sdb');
  });

  it('is the one that another tool gave the VM, and of several an empty one', () => {
    expect(driveForDisc([vda, cd('sda', '/isos/a.iso')])).toBe('sda');
    expect(driveForDisc([cd('hda', '/isos/a.iso'), cd('hdb'), disk('sdb', '/vms/x/data.qcow2')])).toBe('hdb');
  });

  it('is never the drive with the cloud-init seed', () => {
    expect(driveForDisc([cd('sda', seed), vda])).toBeUndefined();
  });
});

describe('callsFor', () => {
  it('asks libvirt once for both definitions, unless the drive is on another bus in each', () => {
    const usb = { ...cd('sdd'), bus: 'usb' };
    expect(callsFor(cd('sdd'), cd('sdd'))).toEqual([['--live', '--config']]);
    expect(callsFor(usb, cd('sdd'))).toEqual([['--live'], ['--config']]);
    expect([callsFor(usb, undefined), callsFor(undefined, usb), callsFor()]).toEqual([[['--live']], [['--config']], []]);
  });
});

describe('pauseInWords', () => {
  const files = new Map([['vda', '/vms/x/disk.qcow2'], ['vdb', '/mnt/san/vms/x/extra-disk-1.qcow2']]);

  it('names the disk that is full, as virsh 10.0 tells it', () => {
    expect(pauseInWords('paused (I/O error)', 'vdb: no space', files))
      .toBe('QEMU paused it, as there is no space left on the disk that holds /mnt/san/vms/x/extra-disk-1.qcow2. Make room there, then resume it.');
  });

  it('is no guesswork about any other failure', () => {
    expect(pauseInWords('paused (I/O error)', 'vda: unspecified error', files)).toMatch(/could not write to one of its disks/);
    expect(pauseInWords('paused (I/O error)', null, files)).toMatch(/could not write to one of its disks/);
  });

  it('says nothing of a pause somebody asked for', () => {
    expect(pauseInWords('paused (user)', 'No errors found', files)).toBeUndefined();
    expect(pauseInWords(null, null, files)).toBeUndefined();
  });
});

describe('planCopy', () => {
  it('takes every image and leaves out the drives without a word', () => {
    expect(planCopy({ live: true, now: [vda, cd('sda', '/seed.iso'), vdb], saved: [vda, cd('sda', '/seed.iso'), vdb], others: [] }, 'the clone'))
      .toMatchObject({ images: [vda, vdb], rest: ['sda'], notes: [] });
  });

  it('says which disks can\'t come, and names every one of them for libvirt, which would copy them otherwise', () => {
    const lun = disk('vdc', '/dev/vg0/data', { sourceType: 'block', format: 'raw' });
    const plan = planCopy({ live: false, now: [], saved: [vda, lun], others: ['sdz'] }, 'this backup');
    expect(plan.images).toEqual([vda]);
    expect(plan.rest).toEqual(['vdc', 'sdz']);
    expect(plan.notes).toEqual(['vdc (the device /dev/vg0/data) and sdz are not in this backup: VirtPilot copies only disks that a VM has as image files.']);
  });

  it('says what there is where there is nothing to copy', () => {
    const volume = disk('vda', 'default/web.qcow2', { sourceType: 'volume' });
    expect(planCopy({ live: false, now: [], saved: [volume], others: [] }, 'the clone').none).toBe('VirtPilot copies only disks that a VM has as image files, and this one has vda (a volume in the storage pool default).');
    expect(planCopy({ live: false, now: [], saved: [cd('sda', '/seed.iso')], others: [] }, 'the clone').none).toMatch(/and this one has none\.$/);
  });

  it('leaves out a disk that a running VM has in only one of its definitions', () => {
    const plan = planCopy({ live: true, now: [vda, vdb], saved: [vda, disk('vdc', '/vms/x/c.qcow2')], others: [] }, 'the clone');
    expect(plan.images).toEqual([vda]);
    expect(plan.rest).toEqual(['vdb']);
    expect(plan.notes).toEqual(['vdb and vdc are not in the clone, as they are only attached or detached when the VM next starts.']);
  });

  it('never takes a disk that is another file after the next start', () => {
    const swapped = disk('vdb', '/vms/x/other.qcow2');
    const plan = planCopy({ live: true, now: [vda, vdb], saved: [vda, swapped], others: [] }, 'the clone');
    expect(plan.images).toEqual([vda]);
    expect(plan.notes).toEqual(['vdb is not in the clone, as it is only attached or detached when the VM next starts.']);
  });
});
