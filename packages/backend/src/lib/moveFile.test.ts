import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { arrivingName, isLeftBehind, isOldDownload, moveFile } from './moveFile.js';

let dir: string;
let src: string;
let dest: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vp-move-'));
  await fs.mkdir(path.join(dir, 'to'));
  src = path.join(dir, 'a.iso');
  dest = path.join(dir, 'to', 'a.iso');
  await fs.writeFile(src, 'new');
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

// The first rename fails as it does between two file systems, and later ones work.
function twoFileSystems(): void {
  const rename = fs.rename;
  let first = true;
  vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (first) {
      first = false;
      throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
    }
    return rename(from, to);
  });
}

const read = (file: string) => fs.readFile(file, 'utf8').catch(() => null);

describe('moveFile', () => {
  it('moves within one file system', async () => {
    await moveFile(src, dest);
    expect([await read(src), await read(dest)]).toEqual([null, 'new']);
  });

  it('moves between two, and leaves nothing behind', async () => {
    twoFileSystems();
    await moveFile(src, dest);
    expect([await read(src), await read(dest)]).toEqual([null, 'new']);
    expect(await fs.readdir(path.join(dir, 'to'))).toEqual(['a.iso']);
  });

  it('never replaces a file unless told to', async () => {
    await fs.writeFile(dest, 'old');
    await expect(moveFile(src, dest)).rejects.toMatchObject({ status: 409 });
    expect([await read(src), await read(dest)]).toEqual(['new', 'old']);
  });

  it('gives a replaced file a new inode, so what has the old one open keeps it', async () => {
    await fs.writeFile(dest, 'old');
    const open = await fs.open(dest, 'r');
    twoFileSystems();
    await moveFile(src, dest, { replace: true });
    expect((await open.readFile()).toString()).toBe('old');
    await open.close();
    expect(await read(dest)).toBe('new');
  });

  it('changes nothing when the last look says no', async () => {
    twoFileSystems();
    await expect(moveFile(src, dest, { beforeSourceGoes: async () => { throw new Error('it was started'); } })).rejects.toThrow('it was started');
    expect(await read(src)).toBe('new');
    expect(await fs.readdir(path.join(dir, 'to'))).toEqual([]);
  });

  it('throws away a copy of a file that was written to meanwhile', async () => {
    twoFileSystems();
    const copyFile = fs.copyFile;
    vi.spyOn(fs, 'copyFile').mockImplementation(async (from, to, mode) => {
      await copyFile(from, to, mode);
      await fs.appendFile(src, 'er');
    });
    await expect(moveFile(src, dest)).rejects.toMatchObject({ status: 409 });
    expect([await read(src), await read(dest)]).toEqual(['newer', null]);
  });
});

describe('names of files on their way in', () => {
  const [, , host, run] = arrivingName().split('-');

  it('takes what an earlier run of this host left for rubbish, and only that', () => {
    expect(arrivingName()).toMatch(/^\.vp-incoming-[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f-]{36}$/);
    expect(isLeftBehind(`.vp-incoming-${host}-00000000-0f2f6c1e-3c55-4b3e-9f0b-6f3f0d2f9a11`)).toBe(true);
    // On its way in now, another host's on the same share, and what nobody here made.
    for (const name of [arrivingName(), `.vp-incoming-00000000-${run}-0f2f6c1e-3c55-4b3e-9f0b-6f3f0d2f9a11`, '.vp-incoming-', 'debian.iso', `x.vp-incoming-${host}-00000000-1`]) {
      expect(isLeftBehind(name)).toBe(false);
    }
  });

  it('knows the downloads of earlier versions', () => {
    expect(isOldDownload('.0f2f6c1e-3c55-4b3e-9f0b-6f3f0d2f9a11.download')).toBe(true);
    for (const name of ['.hidden.download', '0f2f6c1e-3c55-4b3e-9f0b-6f3f0d2f9a11.download', arrivingName()]) expect(isOldDownload(name)).toBe(false);
  });
});
