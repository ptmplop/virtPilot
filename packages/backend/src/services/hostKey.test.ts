import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hostKey } from './hostKey.js';

const homeBefore = process.env.HOME;
let home: string;
let file: string;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'vp-host-key-'));
  file = path.join(home, '.ssh', 'id_ed25519');
  process.env.HOME = home;
});
afterEach(async () => {
  process.env.HOME = homeBefore;
  await fs.rm(home, { recursive: true, force: true });
});

describe('the key this host signs in to its guests with', () => {
  it('is made once for VMs that are made at the same moment', async () => {
    const keys = await Promise.all([hostKey(), hostKey(), hostKey(), hostKey()]);
    expect(new Set(keys.map((key) => key?.publicKey)).size).toBe(1);
    expect(keys[0]?.publicKey).toMatch(/^ssh-ed25519 \S+ virtpilot-host$/);
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  });

  it('stays the same from then on', async () => {
    const first = await hostKey();
    expect(first?.privateKey.length).toBeGreaterThan(0);
    expect(await hostKey()).toEqual(first);
  });

  it('gets its public half back if only the private one is there', async () => {
    const first = await hostKey();
    await fs.rm(`${file}.pub`);
    expect((await hostKey())?.publicKey.split(' ')[1]).toBe(first?.publicKey.split(' ')[1]);
  });

  it('is made again if a power cut left an empty file', async () => {
    await fs.mkdir(path.dirname(file));
    await fs.writeFile(file, '');
    expect((await hostKey())?.privateKey.toString()).toContain('OPENSSH PRIVATE KEY');
  });

  it('is none, not an error, where it can be neither read nor made', async () => {
    await fs.writeFile(path.join(home, '.ssh'), 'not a folder');
    expect(await hostKey()).toBeNull();
  });
});
