import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { makeFolder } from './makeFolder.js';

let dir: string;
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vp-folder-')); });
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

// What Node 20 does on a disk with no space left, or one that is read-only.
function brokenDisk(code: string): string[] {
  const asked: string[] = [];
  vi.spyOn(fs, 'mkdir').mockImplementation(async (folder, opts) => {
    asked.push(String(folder));
    const recursive = typeof opts === 'object' && opts?.recursive;
    throw Object.assign(new Error(recursive ? 'ENOENT: no such file or directory' : code), { code: recursive ? 'ENOENT' : code, path: String(folder) });
  });
  return asked;
}

describe('makeFolder', () => {
  it('makes the ones above it too, and says where it began', async () => {
    expect(await makeFolder(path.join(dir, 'a/b/c'))).toBe(path.join(dir, 'a'));
    expect(await makeFolder(path.join(dir, 'a/b/d'))).toBe(path.join(dir, 'a/b/d'));
    expect(await makeFolder(path.join(dir, 'a/b/c'))).toBeUndefined();
  });

  it('gives the real reason, about the folder that could not be made', async () => {
    const asked = brokenDisk('ENOSPC');
    await expect(makeFolder(path.join(dir, 'a/b/c'))).rejects.toMatchObject({ code: 'ENOSPC', path: path.join(dir, 'a') });
    expect(asked).toEqual([path.join(dir, 'a/b/c'), path.join(dir, 'a')]);
  });

  it('leaves any other failure as it is', async () => {
    await fs.writeFile(path.join(dir, 'file'), '');
    await expect(makeFolder(path.join(dir, 'file/x'))).rejects.toMatchObject({ code: 'ENOTDIR' });
  });
});
