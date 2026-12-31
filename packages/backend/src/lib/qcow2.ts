// Reads what a qcow2 image says about itself, from its own first bytes.
//
// Not with qemu-img: an uploaded image can name any file on the host as its
// data file, and `qemu-img info` opens that file to answer. Nothing here opens
// anything but the image.

import fs from 'fs/promises';

export interface Qcow2Header {
  version: number;
  virtualSizeBytes: number;
  /** The image this one is a layer on, exactly as written in it. */
  backingFile: string | null;
  /** What it says that image is: 'qcow2', 'raw'. Null if it doesn't say, or has none. */
  backingFormat: string | null;
  /** Its contents are in another file, which the image names. */
  externalData: boolean;
}

const MAGIC = 0x514649fb; // "QFI\xfb"
const BACKING_FORMAT = 0xe2792aca;
/** Enough for the header, its extensions and the backing file name, which must all be in the first cluster. */
export const HEADER_BYTES = 65_536;

/** Null for anything that isn't a qcow2 image. */
export function parseQcow2Header(buf: Buffer): Qcow2Header | null {
  if (buf.length < 72 || buf.readUInt32BE(0) !== MAGIC) return null;
  const version = buf.readUInt32BE(4);
  if (version !== 2 && version !== 3) return null;
  const nameAt = Number(buf.readBigUInt64BE(8));
  const nameLength = buf.readUInt32BE(16);
  const virtualSizeBytes = Number(buf.readBigUInt64BE(24));
  let backingFile: string | null = null;
  if (nameAt !== 0 && nameLength > 0) {
    // Longer than qemu itself accepts, or outside what was read: still a layer on something.
    backingFile = nameLength <= 1023 && nameAt + nameLength <= buf.length ? buf.toString('utf8', nameAt, nameAt + nameLength) : '';
  }
  // A list of extensions follows the header, each with a type, a length and its data in eights.
  let backingFormat: string | null = null;
  for (let at = version === 3 && buf.length >= 104 ? buf.readUInt32BE(100) : 72; backingFile !== null && at + 8 <= buf.length;) {
    const type = buf.readUInt32BE(at);
    const length = buf.readUInt32BE(at + 4);
    if (type === 0 || at + 8 + length > buf.length) break;
    if (type === BACKING_FORMAT) backingFormat = buf.toString('utf8', at + 8, at + 8 + length);
    at += 8 + Math.ceil(length / 8) * 8;
  }
  // Version 3 lists what a reader must understand: bit 2 is "the data is in another file".
  const incompatible = version === 3 && buf.length >= 80 ? buf.readBigUInt64BE(72) : 0n;
  return { version, virtualSizeBytes, backingFile, backingFormat, externalData: (incompatible & 4n) !== 0n };
}

export async function readQcow2Header(file: string): Promise<Qcow2Header | null> {
  const handle = await fs.open(file, 'r');
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(HEADER_BYTES), 0, HEADER_BYTES, 0);
    return parseQcow2Header(buffer.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

/**
 * Why an image can't be a template, or null if it can. A VM's disk is a layer
 * on its template, so the template must be a complete qcow2 image of its own.
 */
export async function whyNotATemplate(file: string): Promise<string | null> {
  const header = await readQcow2Header(file);
  if (!header) {
    return 'This is not a qcow2 image. Convert it first, for example with: qemu-img convert -O qcow2 disk.img disk.qcow2';
  }
  if (header.backingFile !== null) {
    return 'This image is only a layer on another image, which is not in it. Make a complete one first, for example with: qemu-img convert -O qcow2 disk.qcow2 full.qcow2';
  }
  if (header.externalData) {
    return 'This image keeps its data in another file, which is not in it. Make a complete one first, for example with: qemu-img convert -O qcow2 disk.qcow2 full.qcow2';
  }
  return null;
}
