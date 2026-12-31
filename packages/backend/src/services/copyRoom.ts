// Whether copies of disk images fit where they are going, asked before the
// first one starts: lib/diskRoom says what happens to the VMs otherwise.

import fs from 'fs/promises';
import path from 'path';
import { assertRoom } from '../lib/diskRoom.js';
import { qemuImg } from './safeExec.js';

export interface PlannedCopy {
  file: string;
  format: string;
  /** The snapshot inside it that is copied, as qemu-img takes it, rather than what it holds now. */
  snapshot?: string;
  dest: string;
}

/**
 * What a whole image takes up once copied, with everything it is layered on. 0 if that can't be told:
 * then it is for the copy to say what is wrong with it.
 */
async function sizeOfCopy({ file, format, snapshot }: PlannedCopy): Promise<number> {
  const args = ['measure', '-U', '-f', format, '-O', 'qcow2', '--output=json', ...(snapshot === undefined ? [] : ['-l', snapshot]), file];
  return qemuImg(args, { timeout: 10 * 60_000 }).then((out) => Number((JSON.parse(out) as { required?: number }).required) || 0, () => 0);
}

/** Refuses copies that don't all fit, whether they go to one disk or several. */
export async function assertCopiesFit(copies: readonly PlannedCopy[]): Promise<void> {
  const disks = new Map<number, { folder: string; needs: number }>();
  for (const copy of copies) {
    const folder = path.dirname(copy.dest);
    const { dev } = await fs.stat(folder);
    const disk = disks.get(dev) ?? { folder, needs: 0 };
    disk.needs += await sizeOfCopy(copy);
    disks.set(dev, disk);
  }
  for (const { folder, needs } of disks.values()) await assertRoom(folder, needs);
}
