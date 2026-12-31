import { describe, expect, it } from 'vitest';
import { fileExists, mayBeThere } from './diskChain.js';

describe('whether a file is there', () => {
  it('is known where VirtPilot can look', async () => {
    expect(await mayBeThere(process.execPath)).toBe(true);
    expect(await mayBeThere('/no/such/folder/web.iso')).toBe(false);
  });

  it('is left to libvirt where it can\'t, as only libvirt sees the folder the host has there', async () => {
    const iso = '/tmp/no-such-folder-of-virtpilots/web.iso';
    expect(await fileExists(iso)).toBe(false);
    expect(await mayBeThere(iso)).toBe(true);
  });
});
