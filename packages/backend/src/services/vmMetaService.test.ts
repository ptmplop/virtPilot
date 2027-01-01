import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const world = vi.hoisted(() => ({ storageRoot: '' }));
vi.mock('../config.js', () => ({ config: world }));

const file = () => path.join(world.storageRoot, 'vm-metadata.json');
const stored = async () => JSON.parse(await fs.readFile(file(), 'utf8')) as Array<{ uuid: string; name: string; password: string }>;
const vm = (uuid: string, password: string) => ({ uuid, name: `vm-${uuid}`, username: 'me', password, createdAt: '2026-12-31T00:00:00.000Z' });

/** As after a restart: the key is read once. */
async function withKey(key: string): Promise<typeof import('./vmMetaService.js')> {
  process.env.ENCRYPTION_KEY = key.repeat(32);
  vi.resetModules();
  return import('./vmMetaService.js');
}

const keyBefore = process.env.ENCRYPTION_KEY;
beforeEach(async () => { world.storageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'vp-meta-')); });
afterEach(async () => {
  if (keyBefore === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = keyBefore;
  vi.restoreAllMocks();
  await fs.rm(world.storageRoot, { recursive: true, force: true });
});

describe('the records of VMs', () => {
  it('keep passwords encrypted, in a file that is only the service\'s', async () => {
    const meta = await withKey('a');
    await meta.saveVmMeta(vm('1', 'secret-one'));
    expect((await stored())[0].password).toMatch(/^enc:v1:/);
    expect((await fs.stat(file())).mode & 0o777).toBe(0o600);
    expect((await meta.getVmMeta('1'))?.password).toBe('secret-one');
  });

  it('change one at a time, and only the one that is meant', async () => {
    const meta = await withKey('a');
    await Promise.all(['1', '2', '3'].map((uuid) => meta.saveVmMeta(vm(uuid, `secret-${uuid}`))));
    await Promise.all([meta.setVmMetaName('2', 'renamed'), meta.deleteVmMeta('1'), meta.setVmMetaName('9', 'nobody')]);
    expect((await meta.listVmMetas()).map(({ uuid, name, password }) => [uuid, name, password])).toEqual([['2', 'renamed', 'secret-2'], ['3', 'vm-3', 'secret-3']]);
  });

  it('keep the passwords of the others while the key is another one', async () => {
    const before = await withKey('a');
    for (const uuid of ['1', '2', '3']) await before.saveVmMeta(vm(uuid, `secret-${uuid}`));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const wrong = await withKey('b');
    expect(await wrong.getVmMeta('1')).toMatchObject({ password: '', sealedPassword: expect.stringMatching(/^enc:v1:/) });
    await wrong.setVmMetaName('1', 'renamed');
    await wrong.changeVmMetaNetworks('1', (networks) => [...networks, { networkId: 'n', mac: 'm', isPrimary: false }]);
    await wrong.deleteVmMeta('2');
    await wrong.saveVmMeta(vm('4', 'secret-4'));
    await wrong.listVmMetas();
    expect(warn).toHaveBeenCalledOnce();
    const back = await withKey('a');
    expect((await back.listVmMetas()).map(({ name, password, networks }) => [name, password, networks?.length])).toEqual([['renamed', 'secret-1', 1], ['vm-3', 'secret-3', undefined], ['vm-4', '', undefined]]);
  });

  it('take a password that can not be read along, into a copy of the VM and into a backup of it', async () => {
    const before = await withKey('a');
    await before.saveVmMeta(vm('1', 'secret-1'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const wrong = await withKey('b');
    const read = (await wrong.getVmMeta('1'))!;
    await wrong.saveVmMeta({ ...read, uuid: '2' });
    const inBackup = wrong.sealed(read);
    expect(inBackup).not.toHaveProperty('sealedPassword');
    expect((await stored())[1]).toEqual({ ...inBackup, uuid: '2' });
    const back = await withKey('a');
    expect([(await back.getVmMeta('2'))?.password, back.opened(inBackup).password]).toEqual(['secret-1', 'secret-1']);
  });

  it('take a new password in place of one that can not be read', async () => {
    const before = await withKey('a');
    await before.saveVmMeta(vm('1', 'secret-1'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const wrong = await withKey('b');
    await wrong.saveVmMeta({ ...(await wrong.getVmMeta('1'))!, password: 'new' });
    expect(await wrong.getVmMeta('1')).toEqual(vm('1', 'new'));
  });

  it('encrypt one from before there was a key with the next change', async () => {
    await fs.writeFile(file(), JSON.stringify([vm('1', 'in the clear'), vm('2', '')]));
    const meta = await withKey('a');
    await meta.setVmMetaName('2', 'renamed');
    expect((await stored()).map((m) => m.password.slice(0, 7))).toEqual(['enc:v1:', '']);
    expect((await meta.getVmMeta('1'))?.password).toBe('in the clear');
  });
});
