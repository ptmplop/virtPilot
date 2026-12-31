// Puts a finished file where it belongs, in one step, whichever file system it
// comes from. Nobody ever sees half of it under its real name, and a file that
// is there already is only replaced when that is what was asked for.

import fs from 'fs/promises';
import { constants, readFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { createHash, randomUUID } from 'crypto';
import { assertRoom } from './diskRoom.js';
import { conflict } from './httpError.js';

// A folder on a NAS can be another host's too, which may be bringing something in at the moment. So
// the name of a file on its way in says which host's it is, and which run of its service.
function thisHost(): string {
  let machineId = '';
  try {
    machineId = readFileSync('/etc/machine-id', 'utf8').trim();
  } catch { /* the name has to do */ }
  // Both, as hosts installed from one image can share the first.
  return createHash('sha256').update(`virtpilot ${machineId} ${os.hostname()}`).digest('hex').slice(0, 8);
}
const OURS = `.vp-incoming-${thisHost()}-`;
const RUN = randomUUID().slice(0, 8);

/** A name for a file still on its way in. Hidden, in no list, and plainly rubbish after a crash. */
export const arrivingName = (): string => `${OURS}${RUN}-${randomUUID()}`;

/** Left by a run of this host's service that stopped in the middle: not by this one, nor another host's. */
export const isLeftBehind = (name: string): boolean => name.startsWith(OURS) && !name.startsWith(`${OURS}${RUN}-`);

/** What an ISO download was called before 2.18.0, whichever host's it is. */
export const isOldDownload = (name: string): boolean => /^\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.download$/.test(name);

async function refuseIfThere(dest: string): Promise<void> {
  try {
    await fs.access(dest);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  throw conflict(`${dest} is there already.`);
}

export async function moveFile(src: string, dest: string, opts: {
  /** Put it over a file of the same name. What has the old one open keeps the old one. */
  replace?: boolean;
  /** Last look before the original goes, after a copy that may have taken hours. A throw leaves everything as it was. */
  beforeSourceGoes?: () => Promise<void>;
} = {}): Promise<void> {
  if (!opts.replace) await refuseIfThere(dest);
  try {
    await fs.rename(src, dest);
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
  }

  const arriving = path.join(path.dirname(dest), arrivingName());
  try {
    const before = await fs.stat(src);
    await assertRoom(path.dirname(dest), before.size);
    await fs.copyFile(src, arriving, constants.COPYFILE_EXCL);
    // On the disk, not in the page cache, before the only other copy is deleted.
    const copied = await fs.open(arriving, 'r+');
    try {
      await copied.sync();
    } finally {
      await copied.close();
    }
    // Anything that wrote to it in the meantime, by whatever route, makes the copy stale.
    const after = await fs.stat(src);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
      throw conflict(`${path.basename(src)} changed while it was being copied, so the copy was thrown away and it stays where it was.`);
    }
    await opts.beforeSourceGoes?.();
    if (!opts.replace) await refuseIfThere(dest);
    await fs.rename(arriving, dest);
  } catch (err) {
    await fs.unlink(arriving).catch(() => {});
    throw err;
  }
  await fs.unlink(src);
}
