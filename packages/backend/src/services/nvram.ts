// A UEFI VM's variables: a small file of its own beside its disks, where the
// firmware keeps the guest's boot entries and Secure Boot keys. libvirt makes an
// empty one for a VM that has none, and then a guest whose installer left its
// boot loader only where its entry points doesn't boot. So a copy of a VM needs
// a copy of this.

import fs from 'fs/promises';
import path from 'path';
import { unescapeXml } from '../lib/domainDisks.js';
import { arrivingName } from '../lib/moveFile.js';
import { fileExists } from './diskChain.js';
import { qemuImg } from './safeExec.js';
import { openToQemu } from './storageHealth.js';
import { makeImage } from './storageService.js';
import type { TraceEntry } from './traceService.js';

/** Where a VM's definition says its UEFI variables are, or null for a BIOS VM. */
export function nvramOf(domainXml: string): string | null {
  const file = domainXml.match(/<nvram\b[^>]*>([^<]+)<\/nvram>/)?.[1];
  return file ? unescapeXml(file.trim()) : null;
}

/**
 * Copies them, over whatever is there. qemu-img does it, as qemu's own user is the only one that may
 * read those of a VM that has run. Says whether there were any: a VM that has never been started has
 * none yet.
 */
export async function copyNvram(from: string | null, to: string, trace?: TraceEntry[]): Promise<boolean> {
  if (!from || !await fileExists(from)) return false;
  const arriving = path.join(path.dirname(to), arrivingName());
  await makeImage(arriving, () => qemuImg(['convert', '-U', '-f', 'raw', '-O', 'raw', from, arriving], { timeout: 60_000, trace }));
  await fs.rename(arriving, to);
  await openToQemu(to);
  return true;
}
