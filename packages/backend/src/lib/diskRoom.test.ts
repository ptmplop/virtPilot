import { describe, expect, it } from 'vitest';
import os from 'os';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { assertRoom, keptFree, whileThereIsRoom, whyNoRoom } from './diskRoom.js';

const MB = 1024 ** 2;
const GB = 1024 ** 3;

describe('keptFree', () => {
  it('is a hundredth of a small disk, and never more than 256 MB', () => {
    expect(keptFree({ freeBytes: 0, totalBytes: 10 * GB })).toBeCloseTo(GB / 10);
    expect(keptFree({ freeBytes: 0, totalBytes: 4000 * GB })).toBe(256 * MB);
  });
});

describe('whyNoRoom', () => {
  const room = { freeBytes: 10 * GB, totalBytes: 100 * GB };

  it('lets through what fits, and leaves the rest of the disk alone', () => {
    expect(whyNoRoom('/mnt/san/vms', 9.7 * GB, room)).toBeNull();
    expect(whyNoRoom('/mnt/san/vms', 0, { freeBytes: GB, totalBytes: 100 * GB })).toBeNull();
  });

  it('says how much is missing and where', () => {
    expect(whyNoRoom('/mnt/san/vms', 12.34 * GB, room))
      .toBe("There isn't room for this: it needs up to 12.4 GB, and the disk that holds /mnt/san/vms has 10 GB free.");
    expect(whyNoRoom('/mnt/san/vms', 12.34 * GB, { freeBytes: 0, totalBytes: 100 * GB })).toMatch(/has 0 MB free\.$/);
  });

  it('explains a refusal of what the free space alone would hold', () => {
    expect(whyNoRoom('/mnt/san/vms', 9.9 * GB, room))
      .toBe("There isn't room for this: it needs up to 9.9 GB, and the disk that holds /mnt/san/vms has 10 GB free, the last 256 MB of which is always left.");
  });

  it('never gives the same figure for what is needed and what there is', () => {
    const why = whyNoRoom('/x', 8.12 * GB, { freeBytes: 8.11 * GB, totalBytes: 100 * GB })!;
    expect(why).toContain('up to 8.2 GB');
    expect(why).toContain('has 8.1 GB free');
  });

  it('counts small things in MB', () => {
    expect(whyNoRoom('/x', 200.5 * MB, { freeBytes: 100.9 * MB, totalBytes: 300 * MB })).toMatch(/up to 201 MB, .* has 100 MB free/);
  });
});

describe('where nobody says how full it is', () => {
  it('refuses nothing', () => {
    expect(whyNoRoom('/mnt/sshfs', 500 * GB, { freeBytes: 0, totalBytes: 0 })).toBeNull();
  });
});

describe('on a real disk', () => {
  it('refuses what no disk holds, as something the storage has no room for', async () => {
    await expect(assertRoom(os.tmpdir(), 1)).resolves.toBeUndefined();
    await expect(assertRoom(os.tmpdir(), Number.MAX_SAFE_INTEGER)).rejects.toMatchObject({ status: 507 });
  });

  it('lets a stream through untouched while there is room', async () => {
    const chunks: Buffer[] = [];
    await pipeline(Readable.from([Buffer.from('abc'), Buffer.from('def')]), whileThereIsRoom(os.tmpdir()), async (source: AsyncIterable<Buffer>) => {
      for await (const chunk of source) chunks.push(chunk);
    });
    expect(Buffer.concat(chunks).toString()).toBe('abcdef');
  });
});
