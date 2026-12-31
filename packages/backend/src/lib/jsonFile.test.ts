import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readJsonList, replaceFile, writeJsonList } from './jsonFile.js';

let dir: string;
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vp-json-')); });
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

describe('lists kept in a file', () => {
  it('has nothing in it before the first write', async () => {
    expect(await readJsonList(path.join(dir, 'none.json'))).toEqual([]);
  });

  it('gives back what was written, and leaves nothing else behind', async () => {
    const file = path.join(dir, 'list.json');
    await writeJsonList(file, [{ a: 1 }], 0o600);
    expect(await readJsonList(file)).toEqual([{ a: 1 }]);
    expect(await fs.readdir(dir)).toEqual(['list.json']);
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  });

  it('never calls a file it could not read an empty one', async () => {
    // A directory in its place: unreadable whoever is asking, root included.
    const file = path.join(dir, 'unreadable.json');
    await fs.mkdir(file);
    await expect(readJsonList(file)).rejects.toThrow();
  });

  it('keeps a copy of one that is not a list, and says so once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const file = path.join(dir, 'broken.json');
    await fs.writeFile(file, '[{"a":1},');
    expect(await readJsonList(file)).toEqual([]);
    expect(await readJsonList(file)).toEqual([]);
    expect(await fs.readFile(`${file}.corrupt`, 'utf8')).toBe('[{"a":1},');
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('leaves the old file and no scraps when the disk is full', async () => {
    const file = path.join(dir, 'settings.json');
    await replaceFile(file, 'old', 0o600);
    // As a full disk answers, once the new file is there and holds part of the text.
    const open = fs.open;
    const spy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      vi.spyOn(handle, 'sync').mockRejectedValue(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }));
      return handle;
    });
    await expect(replaceFile(file, 'new', 0o600)).rejects.toThrow('ENOSPC');
    spy.mockRestore();
    expect(await fs.readFile(file, 'utf8')).toBe('old');
    expect(await fs.readdir(dir)).toEqual(['settings.json']);
  });

  it('leaves the old list and no scraps when a write fails', async () => {
    const file = path.join(dir, 'list.json');
    await writeJsonList(file, [1]);
    const loop: unknown[] = [];
    loop.push(loop);
    await expect(writeJsonList(file, loop)).rejects.toThrow();
    expect(await readJsonList(file)).toEqual([1]);
    expect(await fs.readdir(dir)).toEqual(['list.json']);
  });
});
