import { describe, expect, it } from 'vitest';
import { copyName, disksAmong, nextDiskTarget, nextExtraDiskName } from './diskNames.js';
import { validateDiskTarget, validateFilename } from './validate.js';

describe('nextDiskTarget', () => {
  it('starts after the primary disk', () => {
    expect(nextDiskTarget(['vda'])).toBe('vdb');
    expect(nextDiskTarget([])).toBe('vdb');
  });
  it('fills a gap rather than counting', () => {
    expect(nextDiskTarget(['vda', 'vdc', 'sdb'])).toBe('vdb');
    expect(nextDiskTarget(['vda', 'vdb', 'vdd'])).toBe('vdc');
  });
  it('goes on past vdz as the kernel does', () => {
    const letters = [...'abcdefghijklmnopqrstuvwxyz'].map((c) => `vd${c}`);
    expect(nextDiskTarget(letters)).toBe('vdaa');
    expect(nextDiskTarget([...letters, 'vdaa'])).toBe('vdab');
    expect(validateDiskTarget('vdaa')).toBe('vdaa');
  });
});

describe('nextExtraDiskName', () => {
  it('never gives out a name that is in use', () => {
    expect(nextExtraDiskName([])).toBe('extra-disk-1.qcow2');
    expect(nextExtraDiskName(['disk.qcow2', 'extra-disk-1.qcow2'])).toBe('extra-disk-2.qcow2');
    // One disk of two was taken away: a count of one would give the other's name.
    expect(nextExtraDiskName(['extra-disk-2.qcow2'])).toBe('extra-disk-1.qcow2');
    expect(nextExtraDiskName(['extra-disk-1.qcow2', 'extra-disk-2.qcow2', 'extra-disk-4.qcow2'])).toBe('extra-disk-3.qcow2');
  });
});

describe('disksAmong', () => {
  const vm = 'd83cfe86-2f1b-4c55-9a51-0c7f6c1f2a10';
  it('finds the disks among what else is in the folder', () => {
    const others = [`${vm}-nvram.fd`, 'name.txt', '.vp-incoming-1a2b3c4d5e6f', '.hidden.qcow2', 'notes.qcow2.txt', 'web 01.qcow2', 'disk.img'];
    expect(disksAmong(['disk.qcow2', ...others, 'extra-disk-1.qcow2', 'extra-disk-1767170000000.qcow2'], vm)).toEqual(['disk.qcow2', 'extra-disk-1.qcow2', 'extra-disk-1767170000000.qcow2']);
  });
  it('takes no layer for a disk of its own', () => {
    expect(disksAmong([`${vm}-vda-before-upgrade.qcow2`, `${vm}-vda-revert-1767170000000.qcow2`, `${vm}-vdb-vpbk-20261231T080000Z-1a2b3c.qcow2`], vm)).toEqual([]);
  });
});

describe('copyName', () => {
  it('keeps the name of a disk VirtPilot made', () => {
    expect(copyName('disk.qcow2')).toBe('disk.qcow2');
    expect(copyName('extra-disk-2.qcow2')).toBe('extra-disk-2.qcow2');
  });

  it('gives any other a name that a restore takes', () => {
    for (const [from, to] of [['web 01.img', 'web-01.img.qcow2'], ['.hidden', 'hidden.qcow2'], ['Datenträger.raw', 'Datentr-ger.raw.qcow2'], ['--.QCOW2', 'QCOW2.qcow2'], ['   ', 'disk.qcow2']]) {
      expect(copyName(from)).toBe(to);
      expect(validateFilename(copyName(from))).toBe(to);
    }
  });
});
