// What a disk image is built on. A VM's disk is usually a layer on a template,
// and each snapshot of a UEFI VM adds another layer, so deleting or writing the
// wrong file here takes other disks with it.

import fs from 'fs/promises';
import path from 'path';
import { HttpError } from '../lib/httpError.js';
import { readQcow2Header } from '../lib/qcow2.js';
import { qemuImg } from './safeExec.js';
import { assertFileReady } from './storageDirService.js';

interface Under { file: string; format: string | null }

/** What is directly under an image, or null for a complete one. */
async function under(file: string): Promise<Under | null> {
  await assertFileReady(file);
  let found: { file: string | null; format: string | null };
  try {
    const header = await readQcow2Header(file);
    found = { file: header?.backingFile ?? null, format: header?.backingFormat ?? null };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw new HttpError(409, `The disk image ${file} is not there.`);
    if (code !== 'EACCES' && code !== 'EPERM') throw err;
    // libvirt gives a running VM's newest layer to qemu alone, whose qemu-img can still read it.
    const info = JSON.parse(await qemuImg(['info', '-U', '-f', 'qcow2', '--output=json', file], { timeout: 60_000 })) as { 'backing-filename'?: string; 'backing-filename-format'?: string };
    found = { file: info['backing-filename'] ?? null, format: info['backing-filename-format'] ?? null };
  }
  if (!found.file) return null;
  // As written in the image: "json:" or "nbd://" is no file of ours, and is as deep as anyone here can look.
  if (/^[a-z0-9+.-]+:/i.test(found.file)) return { ...found, file: found.file };
  return { ...found, file: path.isAbsolute(found.file) ? path.normalize(found.file) : path.resolve(path.dirname(file), found.file) };
}

/**
 * The file directly under a qcow2 image, as an absolute path, or null for a complete one. Throws if
 * it can't be read: 409 for an image that is gone, 503 while the storage it is on is.
 */
export async function backingOf(file: string): Promise<string | null> {
  return (await under(file))?.file ?? null;
}

/**
 * An image and everything it is read through, top first. Throws rather than return part of it, unless
 * `asFarAsThere` asks for as much of it as there is: down to an image that is gone, or to a template on
 * storage that is away. What is in a raw image is the guest's to write, so one is never taken for a layer
 * because it looks like it: that would let a guest name a file of the host's.
 */
export async function chainOf(image: { source: string; format: string }, { asFarAsThere = false } = {}): Promise<string[]> {
  let top: Under = { file: path.normalize(image.source), format: image.format };
  const chain = [top.file];
  while (top.format !== 'raw' && path.isAbsolute(top.file)) {
    const next = await under(top.file).catch((err: unknown) => {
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
    if (!await fileExists(top.file)) throw new HttpError(409, `The disk image ${top.file} is not there.`);
  }
  return chain;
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
