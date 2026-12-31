// What a disk image is built on. A VM's disk is usually a layer on a template,
// and each snapshot of a UEFI VM adds another layer, so deleting or writing the
// wrong file here takes other disks with it.
//
// Not every image can be looked into. A VM made with another tool has its disks
// where that put them, and while it is off they are often root's alone. libvirt
// is root and opens them when it starts, so that is no fault, and nothing that
// can leave the looking to libvirt fails for it: see ImageClosed.

import fs from 'fs/promises';
import path from 'path';
import { isImage, type DomainDisk } from '../lib/domainDisks.js';
import { conflict, HttpError, ImageClosed } from '../lib/httpError.js';
import { HEADER_BYTES, parseQcow2Header, readQcow2Header } from '../lib/qcow2.js';
import { closedInWords, isKeptFromUs, isKeptOut, saysClosed } from '../lib/storageErrors.js';
import { firstBytesAsRoot, qemuImg } from './safeExec.js';
import { assertFileReady, holding } from './storageDirService.js';
import { giveToQemu } from './storageHealth.js';
import type { TraceEntry } from './traceService.js';

/** qemu-img at work on one of a VM's images. Throws ImageClosed if it may not open that. */
export async function onImage(image: string, args: readonly string[], opts: Parameters<typeof qemuImg>[1] = {}): Promise<string> {
  try {
    return await qemuImg(args, opts);
  } catch (err) {
    throw saysClosed(image, String((err as { stderr?: unknown }).stderr ?? '')) ? new ImageClosed(image, err) : err;
  }
}

interface Under { file: string; format: string | null }

/** What is directly under an image, or null for a complete one. */
async function under(file: string, evenIfClosed: boolean): Promise<Under | null> {
  await assertFileReady(file);
  let found: { file: string | null; format: string | null };
  try {
    const header = await readQcow2Header(file);
    found = { file: header?.backingFile ?? null, format: header?.backingFormat ?? null };
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (!isKeptOut(file, code)) {
      if (code === 'ENOENT') throw new HttpError(409, `The disk image ${file} is not there.`);
      throw err;
    }
    // libvirt gives a running VM's newest layer to qemu alone, whose qemu-img can still read it.
    found = await onImage(file, ['info', '-U', '-f', 'qcow2', '--output=json', file], { timeout: 60_000 }).then((said) => {
      const info = JSON.parse(said) as { 'backing-filename'?: string; 'backing-filename-format'?: string };
      return { file: info['backing-filename'] ?? null, format: info['backing-filename-format'] ?? null };
    }, async (closed: unknown) => {
      if (!evenIfClosed || !(closed instanceof ImageClosed)) throw closed;
      const header = parseQcow2Header(await firstBytesAsRoot(file, HEADER_BYTES));
      return { file: header?.backingFile ?? null, format: header?.backingFormat ?? null };
    });
  }
  if (!found.file) return null;
  // As written in the image: "json:" or "nbd://" is no file of ours, and is as deep as anyone here can look.
  if (/^[a-z0-9+.-]+:/i.test(found.file)) return { ...found, file: found.file };
  return { ...found, file: path.isAbsolute(found.file) ? path.normalize(found.file) : path.resolve(path.dirname(file), found.file) };
}

/**
 * The file directly under a qcow2 image, as an absolute path, or null for a complete one. Throws if
 * it can't be read: 409 for an image that is gone, 503 while the storage it is on is, and ImageClosed
 * for one that is only closed to VirtPilot.
 */
export async function backingOf(file: string): Promise<string | null> {
  return (await under(file, false))?.file ?? null;
}

/**
 * An image and everything it is read through, top first. Throws rather than return part of it, unless
 * `asFarAsThere` asks for as much of it as there is: down to an image that is gone, or to a template on
 * storage that is away. What is in a raw image is the guest's to write, so one is never taken for a layer
 * because it looks like it: that would let a guest name a file of the host's. `evenIfClosed` has root
 * read what is closed to VirtPilot, for what would do harm if it went on without knowing.
 */
export async function chainOf(image: { source: string; format: string }, { asFarAsThere = false, evenIfClosed = false } = {}): Promise<string[]> {
  let top: Under = { file: path.normalize(image.source), format: image.format };
  const chain = [top.file];
  while (top.format !== 'raw' && path.isAbsolute(top.file)) {
    const next = await under(top.file, evenIfClosed).catch((err: unknown) => {
      // A layer is always beside what it is on, so nothing of the VM's is under one that is elsewhere.
      const enough = err instanceof HttpError && (err.status === 409 || (err.status === 503 && path.dirname(top.file) !== path.dirname(chain[0])));
      if (asFarAsThere && enough) return null;
      throw err;
    });
    if (!next) return chain;
    if (chain.includes(next.file)) throw new Error(`The disk image ${next.file} is built on itself.`);
    chain.push(next.file);
    top = next;
  }
  // Whether it is there still matters.
  if (path.isAbsolute(top.file) && !asFarAsThere) {
    await assertFileReady(top.file);
    if (!await mayBeThere(top.file)) throw new HttpError(409, `The disk image ${top.file} is not there.`);
  }
  return chain;
}

/**
 * Opens the disks of a VM to the user that all work on them is done as. For before that work begins:
 * the disks of a VM that runs are open, and VirtPilot's own always.
 */
export async function openDisks(disks: readonly DomainDisk[], trace?: TraceEntry[]): Promise<void> {
  for (const { source } of disks.filter(isImage)) {
    if (await holding(source)) continue;
    await assertFileReady(source);
    await giveToQemu(source, trace);
  }
}

/** Refuses what needs a new file beside a VM's disk where VirtPilot can't make one, as in libvirt's own folder. */
export async function assertCanWriteBeside(disk: string, instead: string): Promise<void> {
  const folder = path.dirname(disk);
  await fs.access(folder, fs.constants.W_OK | fs.constants.X_OK).catch((err: NodeJS.ErrnoException) => {
    if (!isKeptOut(disk, err.code)) return;
    throw conflict(isKeptFromUs(disk) ? closedInWords(disk) : `VirtPilot's service user is not allowed to write in ${folder}, where this VM has a disk. ${instead}`);
  });
}

export async function fileExists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

/** The same as far as VirtPilot can tell. One it can't look for is libvirt's to find missing. */
export async function mayBeThere(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (isKeptOut(file, code)) return true;
    if (code === 'ENOENT') return false;
    throw err;
  }
}
