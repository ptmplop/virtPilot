// Names for a disk added to a VM. Never from a count: with a disk taken away,
// the count points at a name one of the others still has.

import { layerTarget } from './snapshotChain.js';
import { isFilename } from './validate.js';

/** The first of vdb, vdc, ... vdz, vdaa, ... that isn't taken. */
export function nextDiskTarget(taken: Iterable<string>): string {
  const used = new Set(taken);
  for (let n = 1; ; n++) {
    let suffix = '';
    for (let i = n; i >= 0; i = Math.floor(i / 26) - 1) suffix = String.fromCharCode(97 + (i % 26)) + suffix;
    if (!used.has(`vd${suffix}`)) return `vd${suffix}`;
  }
}

/** The first of extra-disk-1.qcow2, extra-disk-2.qcow2, ... that isn't taken. */
export function nextExtraDiskName(taken: Iterable<string>): string {
  const used = new Set(taken);
  for (let n = 1; ; n++) {
    if (!used.has(`extra-disk-${n}.qcow2`)) return `extra-disk-${n}.qcow2`;
  }
}

/**
 * Which of the files in a VM's folder are its disks, for when there is no record of them. A layer is
 * not one: it is part of the disk it is on.
 */
export const disksAmong = (names: readonly string[], vmUuid: string): string[] => names.filter((name) => name.endsWith('.qcow2') && isFilename(name) && !layerTarget(name, vmUuid));

/** What the copy of a disk image is called. It is always a qcow2, and a restore only takes plain names. */
export function copyName(filename: string): string {
  const plain = filename.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^[^A-Za-z0-9]+/, '') || 'disk';
  return /\.qcow2$/i.test(plain) ? plain : `${plain}.qcow2`;
}
