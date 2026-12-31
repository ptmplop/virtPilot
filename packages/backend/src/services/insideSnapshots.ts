// The snapshots kept inside a VM's images, and the work on those of a VM that is off.
//
// libvirt has qemu-img do that work as root, whom a network share may trust with nothing. It then
// can't take one or go back to one, and says it has deleted one that is still in there with all of its
// space (measured on 10.0). So it is done here, as the user QEMU runs as, and libvirt is only told.
// With the VM running QEMU does it itself. An image that is closed to that user is the other way
// round, and left to libvirt by whoever asks: everything here throws ImageClosed for one.

import type { TraceEntry } from './traceService.js';
import { conflict, failureOf, HttpError, ImageClosed } from '../lib/httpError.js';
import { mayBeThere, onImage } from './diskChain.js';
import { ALL_DAY, virsh } from './domain.js';
import { assertFileReady } from './storageDirService.js';

export interface InsideSnapshot {
  /** QEMU's own number for it, which another one may have for a name. */
  id: string;
  name: string;
  /** Bytes of the guest's memory saved with it. */
  memory: number;
}

export async function snapshotsInside(image: string): Promise<InsideSnapshot[]> {
  await assertFileReady(image);
  const info = JSON.parse(await onImage(image, ['info', '-U', '-f', 'qcow2', '--output=json', image], { timeout: 60_000 })) as {
    snapshots?: Array<{ id: string; name: string; 'vm-state-size'?: number }>;
  };
  return (info.snapshots ?? []).map((snap) => ({ id: String(snap.id), name: snap.name, memory: snap['vm-state-size'] ?? 0 }));
}

export async function keeps(image: string, name: string): Promise<boolean> {
  await assertFileReady(image);
  return await mayBeThere(image) && (await snapshotsInside(image)).some((snap) => snap.name === name);
}

/**
 * The one QEMU would bring back in place of this one, if there is one: asked for a name, it looks for
 * a snapshot with that number first (measured on 8.2).
 */
export const takenFor = (name: string, inside: readonly InsideSnapshot[]): InsideSnapshot | undefined =>
  inside.find((snap) => snap.id === name && snap.name !== name);

/** Takes one in every image, or in none. */
export async function takeInside(images: readonly string[], name: string, trace: TraceEntry[]): Promise<void> {
  const taken: string[] = [];
  try {
    for (const image of images) {
      await onImage(image, ['snapshot', '-c', name, image], { timeout: ALL_DAY, trace });
      taken.push(image);
    }
  } catch (err) {
    await dropInside(taken, name, trace).catch((also: unknown) => console.warn(`[snapshots] "${name}" is still in ${taken.join(', ')}: ${failureOf(also).error}`));
    throw err;
  }
}

export async function dropInside(images: readonly string[], name: string, trace: TraceEntry[]): Promise<void> {
  for (const image of images) if (await keeps(image, name)) await onImage(image, ['snapshot', '-d', name, image], { timeout: ALL_DAY, trace });
}

/**
 * Has the QEMU of a running VM drop it from every image it has open. Not by way of libvirt, which
 * refuses once another disc is in the CD drive, crashes if a disk has been taken off since, and takes
 * no notice when QEMU says it failed (all measured on 10.0).
 */
export async function dropInRunning(vmUuid: string, name: string, trace: TraceEntry[]): Promise<void> {
  const said = (await virsh(['qemu-monitor-command', vmUuid, '--hmp', `delvm "${name.replace(/["\\]/g, '\\$&')}"`], trace, ALL_DAY)).trim();
  if (/is writable but does not support snapshots/.test(said)) throw conflict("QEMU can't delete a snapshot while the VM runs with a disk that is not a qcow2 image. Shut the VM down first.");
  if (said) throw new HttpError(500, `QEMU could not delete the snapshot: ${said.replace(/^Error: /, '')}`);
}

/** Puts every image back to it, by its number, which is never taken for anything else. */
export async function goBackInside(images: readonly string[], name: string, trace: TraceEntry[]): Promise<void> {
  const ids = await Promise.all(images.map(async (image) => {
    const found = (await snapshotsInside(image)).find((snap) => snap.name === name);
    if (!found) throw conflict(`The snapshot "${name}" is not in ${image} any more.`);
    return found.id;
  }));
  for (const [i, image] of images.entries()) {
    await onImage(image, ['snapshot', '-a', ids[i], image], { timeout: ALL_DAY, trace }).catch((err: unknown) => {
      // libvirt puts all of them back, and with one that is there already that changes nothing.
      if (i === 0 || err instanceof ImageClosed) throw err;
      const { status, error } = failureOf(err);
      throw new HttpError(status, `${images.slice(0, i).join(', ')} ${i === 1 ? 'is' : 'are'} back at "${name}" and ${images.slice(i).join(', ')} ${images.length - i === 1 ? 'is' : 'are'} not. ${error} Restore the snapshot again once that is put right, before this VM is started.`, err);
    });
  }
}
