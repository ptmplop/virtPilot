import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { parseQcow2Header, readQcow2Header, whyNotATemplate } from './qcow2.js';

function image(opts: { version?: number; backing?: string; backingFormat?: string; nameLength?: number; externalData?: boolean; size?: bigint } = {}): Buffer {
  const buf = Buffer.alloc(4096);
  buf.writeUInt32BE(0x514649fb, 0);
  buf.writeUInt32BE(opts.version ?? 3, 4);
  if (opts.backing !== undefined) {
    buf.writeBigUInt64BE(512n, 8);
    buf.writeUInt32BE(opts.nameLength ?? Buffer.byteLength(opts.backing), 16);
    buf.write(opts.backing, 512);
  }
  buf.writeBigUInt64BE(opts.size ?? 10_737_418_240n, 24);
  const version = opts.version ?? 3;
  const headerLength = version === 3 ? 112 : 72;
  if (version === 3) buf.writeUInt32BE(headerLength, 100);
  if (opts.externalData) buf.writeBigUInt64BE(4n, 72);
  if (opts.backingFormat !== undefined) {
    // Something else first, of a length that needs padding, as qemu-img writes its feature names.
    buf.writeUInt32BE(0x6803f857, headerLength);
    buf.writeUInt32BE(5, headerLength + 4);
    buf.writeUInt32BE(0xe2792aca, headerLength + 16);
    buf.writeUInt32BE(opts.backingFormat.length, headerLength + 20);
    buf.write(opts.backingFormat, headerLength + 24);
  }
  return buf;
}

describe('parseQcow2Header', () => {
  it('reads a complete image', () => {
    expect(parseQcow2Header(image())).toEqual({ version: 3, virtualSizeBytes: 10_737_418_240, backingFile: null, backingFormat: null, externalData: false });
    expect(parseQcow2Header(image({ version: 2 }))?.version).toBe(2);
  });

  it('reads the image it is a layer on', () => {
    expect(parseQcow2Header(image({ backing: '/etc/shadow' }))?.backingFile).toBe('/etc/shadow');
    expect(parseQcow2Header(image({ backing: 'json:{"driver":"raw"}' }))?.backingFile).toBe('json:{"driver":"raw"}');
  });

  it('reads what that image is said to be', () => {
    expect(parseQcow2Header(image({ backing: '/a.qcow2', backingFormat: 'qcow2' }))?.backingFormat).toBe('qcow2');
    expect(parseQcow2Header(image({ backing: '/a.img', backingFormat: 'raw' }))?.backingFormat).toBe('raw');
    expect(parseQcow2Header(image({ backing: '/a.img', version: 2, backingFormat: 'raw' }))?.backingFormat).toBe('raw');
    expect(parseQcow2Header(image({ backing: '/a.qcow2' }))?.backingFormat).toBeNull();
  });

  it('never calls a layer complete because its name is out of reach', () => {
    expect(parseQcow2Header(image({ backing: 'x', nameLength: 900_000 }))?.backingFile).toBe('');
  });

  it('sees data kept in another file', () => {
    expect(parseQcow2Header(image({ externalData: true }))?.externalData).toBe(true);
    // Version 2 has no such field: those bytes belong to something else.
    expect(parseQcow2Header(image({ version: 2, externalData: true }))?.externalData).toBe(false);
  });

  it('is not fooled by anything else', () => {
    expect(parseQcow2Header(Buffer.from('hello'))).toBeNull();
    expect(parseQcow2Header(Buffer.alloc(4096))).toBeNull();
    expect(parseQcow2Header(image({ version: 1 }))).toBeNull();
    expect(parseQcow2Header(image().subarray(0, 40))).toBeNull();
  });
});

describe('whyNotATemplate', () => {
  let dir: string;
  beforeAll(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vp-qcow2-')); });
  afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); });

  const write = async (name: string, buf: Buffer) => {
    const file = path.join(dir, name);
    await fs.writeFile(file, buf);
    return file;
  };

  it('takes a complete qcow2 image, whatever it is called', async () => {
    expect(await whyNotATemplate(await write('noble.img', image()))).toBeNull();
  });

  it('refuses raw, layers and split images, and says what to do', async () => {
    expect(await whyNotATemplate(await write('raw.qcow2', Buffer.alloc(8192)))).toMatch(/not a qcow2 image.*qemu-img convert/);
    expect(await whyNotATemplate(await write('layer.qcow2', image({ backing: '/etc/shadow' })))).toMatch(/only a layer/);
    expect(await whyNotATemplate(await write('split.qcow2', image({ externalData: true })))).toMatch(/data in another file/);
    expect(await whyNotATemplate(await write('empty.qcow2', Buffer.alloc(0)))).toMatch(/not a qcow2 image/);
  });

  it('reads only the start of the file', async () => {
    const file = await write('long.qcow2', Buffer.concat([image(), Buffer.alloc(200_000)]));
    expect((await readQcow2Header(file))?.version).toBe(3);
  });
});
