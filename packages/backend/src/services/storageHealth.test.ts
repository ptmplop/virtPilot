import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { Mount } from '../lib/mountInfo.js';

const world = vi.hoisted(() => ({
  mounts: [] as unknown[],
  fstab: [] as string[],
  stat: (async () => '4096 1000 400') as (mountPoint: string, as: string) => Promise<string>,
  db: null as unknown,
}));

vi.mock('../lib/mountInfo.js', async (original) => ({
  ...await original<typeof import('../lib/mountInfo.js')>(),
  readMounts: () => world.mounts,
  readFstab: () => world.fstab,
}));
vi.mock('./safeExec.js', () => ({ run: vi.fn(async (_file: string, args: string[]) => world.stat(args[3], args[4])) }));
vi.mock('./db.js', () => ({ getDb: () => world.db }));
vi.mock('../config.js', () => ({ config: { backupRoot: '/nowhere/backups', storageRoot: '/nowhere' } }));

let dir: string;
const root: Mount = { mountPoint: '/', fsType: 'ext4', source: '/dev/vda1', readOnly: false };
const nas = (over: Partial<Mount> = {}): Mount => ({ mountPoint: dir, fsType: 'nfs4', source: 'nas:/vms', readOnly: false, ...over });

// The answers it remembers belong to one test.
let health: typeof import('./storageHealth.js');
let onAPage: typeof import('../lib/page.js').forAPage;

beforeEach(async () => {
  vi.resetModules();
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vp-health-')));
  await fs.mkdir(path.join(dir, 'vms'));
  const db = new Database(':memory:');
  db.exec('CREATE TABLE known_mounts (path TEXT PRIMARY KEY, mount_point TEXT NOT NULL)');
  Object.assign(world, { mounts: [root], fstab: [], stat: async () => '4096 1000 400', db });
  health = await import('./storageHealth.js');
  onAPage = (await import('../lib/page.js')).forAPage;
});
afterEach(async () => {
  vi.useRealTimers();
  await fs.rm(dir, { recursive: true, force: true });
});

const san = () => ({ label: '"SAN"', path: dir });

describe('folderHealth', () => {
  it('gives a local folder the sizes of the disk it is on', async () => {
    const h = await health.folderHealth(san());
    expect(h).toMatchObject({ state: 'ok', words: null });
    expect(h.totalBytes).toBeGreaterThan(0);
  });

  it('remembers where a folder was mounted, and says so when it no longer is', async () => {
    world.mounts = [root, nas()];
    expect(await health.folderHealth(san())).toMatchObject({ state: 'ok', totalBytes: 4_096_000, freeBytes: 1_638_400 });
    world.mounts = [root];
    const h = await health.folderHealth(san());
    expect(h.state).toBe('not-mounted');
    expect(h.words).toBe(`"SAN" is not mounted (${dir}). Mount it on the host and try again.`);
    await expect(health.assertFolderReady(san(), { toRead: true })).rejects.toMatchObject({ status: 503 });
  });

  it('knows from fstab, before it has ever seen it mounted', async () => {
    world.fstab = [dir];
    expect((await health.folderHealth({ label: '"SAN"', path: path.join(dir, 'vms') })).state).toBe('not-mounted');
  });

  describe('of a folder that an automounter mounts when it is used', () => {
    const auto = (mountPoint: string): Mount => ({ mountPoint, fsType: 'autofs', source: 'auto.nas', readOnly: false });
    const share = () => nas({ mountPoint: `${dir}/vms` });
    const inside = () => ({ label: '"SAN"', path: `${dir}/vms` });
    // Whoever looks at the folder has it mounted.
    const mountsWhenAsked = (then: () => Mount[]) => { world.stat = async (at) => { if (at.startsWith(`${dir}/vms`)) world.mounts = then(); return '4096 1000 400'; }; };

    it('has it mounted again, whether or not it was seen mounted before', async () => {
      for (const above of [auto(dir), auto(`${dir}/vms`)]) {
        for (let times = 0; times < 2; times++) {
          world.mounts = [root, above];
          mountsWhenAsked(() => [root, above, share()]);
          vi.resetModules();
          health = await import('./storageHealth.js');
          expect(await health.folderHealth(inside())).toMatchObject({ state: 'ok', totalBytes: 4_096_000 });
        }
      }
    });

    it('has it mounted again when it was taken off right after somebody looked', async () => {
      world.mounts = [root, auto(dir)];
      mountsWhenAsked(() => [root, auto(dir), share()]);
      expect((await health.folderHealth(inside())).state).toBe('ok');
      world.mounts = [root, auto(dir)];
      expect((await onAPage(() => health.folderHealth(inside()))).state).toBe('ok');
      world.mounts = [root, auto(dir)];
      await health.assertFileAnswers(`${dir}/vms/a.iso`);
    });

    it('says so if that fails', async () => {
      world.mounts = [root, auto(dir)];
      const h = await health.folderHealth(inside());
      expect(h.state).toBe('not-mounted');
      expect(h.words).toBe(`"SAN" is not mounted (${dir}/vms). The host mounts it when it is used, and that failed. Check that the storage server is up and that this host can reach it.`);
      await expect(health.assertFileAnswers(`${dir}/vms/a.iso`)).rejects.toMatchObject({ status: 503 });
    });

    it('says something else if the automounter is not there either', async () => {
      world.mounts = [root, auto(dir), share()];
      expect((await health.folderHealth(inside())).state).toBe('ok');
      world.mounts = [root];
      expect((await health.folderHealth(inside())).words).toBe(`"SAN" is not mounted (${dir}/vms). Mount it on the host and try again.`);
    });
  });

  it('takes the folder without its volume when told to, until something is mounted there again', async () => {
    world.fstab = [dir];
    health.useWithoutMount(dir);
    expect((await health.folderHealth(san())).state).toBe('ok');
    world.mounts = [root, nas()];
    expect((await health.folderHealth(san())).state).toBe('ok');
    world.mounts = [root];
    expect((await health.folderHealth(san())).state).toBe('not-mounted');
  });

  it('forgets a folder and what is in it, and no neighbour with a longer name', async () => {
    const db = world.db as Database.Database;
    for (const p of [dir, `${dir}/vms`, `${dir}-2`]) db.prepare('INSERT INTO known_mounts VALUES (?, ?)').run(p, '/x');
    health.forgetMounts(dir);
    expect(db.prepare('SELECT path FROM known_mounts').all()).toEqual([{ path: `${dir}-2` }]);
  });

  it('gives up on a share that does not answer, and does not wait for it again on a page', async () => {
    world.mounts = [root, nas()];
    let asked = 0;
    world.stat = () => { asked++; return new Promise(() => {}); };
    vi.useFakeTimers();
    const first = onAPage(() => health.folderHealth(san()));
    await vi.advanceTimersByTimeAsync(4_100);
    expect(await first).toMatchObject({ state: 'not-answering' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await onAPage(() => health.folderHealth(san()))).words).toContain('is not answering (nas:/vms on ');
    expect(asked).toBe(1);
  });

  it('gives disks that were asleep time to wake up when there is something to do, and only once', async () => {
    world.mounts = [root, nas()];
    let wake = (_said: string) => {};
    world.stat = () => new Promise((resolve) => { wake = resolve; });
    vi.useFakeTimers();
    let ready = false;
    const work = () => { void health.assertFolderReady(san()).then(() => { ready = true; }, () => {}); };
    work();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await onAPage(() => health.folderHealth(san()))).toMatchObject({ state: 'not-answering' });
    expect(ready).toBe(false);
    wake('4096 1000 400');
    await vi.waitFor(() => expect(ready).toBe(true));

    // It goes away for good: whoever comes after the first has nothing left to wait for.
    await vi.advanceTimersByTimeAsync(5_000);
    work();
    await vi.advanceTimersByTimeAsync(31_000);
    const refused = vi.fn();
    void health.assertFolderReady(san()).catch(refused);
    await vi.waitFor(() => expect(refused).toHaveBeenCalledOnce());
  });

  it('says a stale share must be mounted again', async () => {
    world.mounts = [root, nas()];
    world.stat = async () => `stat: cannot read file system information for '${dir}': Stale file handle`;
    expect((await health.folderHealth(san())).words).toContain('mount it again');
  });

  it('gives a disk longer, and does not blame a server for it', async () => {
    world.mounts = [root, nas({ fsType: 'ext4', source: '/dev/mapper/san' })];
    const asked: string[] = [];
    world.stat = (_at, as) => { asked.push(as); return new Promise(() => {}); };
    vi.useFakeTimers();
    let h: Awaited<ReturnType<typeof health.folderHealth>> | null = null;
    void onAPage(() => health.folderHealth(san())).then((found) => { h = found; });
    await vi.advanceTimersByTimeAsync(9_000);
    expect(h).toBeNull();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(h).toMatchObject({ state: 'not-answering', words: `"SAN" is not answering (/dev/mapper/san on ${dir}). Check the disk, or the storage server it comes from.` });
    expect(asked).toEqual(['disk']);
  });

  it('says that a file system was shut down, which the mount list does not', async () => {
    world.mounts = [root, nas({ fsType: 'ext4', source: '/dev/mapper/san' })];
    world.stat = async () => `4096 1000 400\ndd: failed to open '${dir}/vms/a': Input/output error`;
    const h = await health.folderHealth(san());
    expect(h.state).toBe('failed');
    expect(h.words).toContain('mount it again');
    expect(health.canRead(h)).toBe(false);
  });

  it('lets a read-only folder be read, and not written', async () => {
    world.mounts = [root, nas({ fsType: 'ext4', readOnly: true })];
    expect((await health.folderHealth(san())).state).toBe('read-only');
    await expect(health.assertFolderReady(san(), { toRead: true })).resolves.toBeUndefined();
    await expect(health.assertFolderReady(san())).rejects.toMatchObject({ status: 503 });
  });

  it('tells a folder that has gone from one that is still to be made', async () => {
    const gone = path.join(dir, 'gone');
    expect((await health.folderHealth({ label: '"SAN"', path: gone })).state).toBe('missing');
    expect((await health.folderHealth({ label: '"SAN"', path: gone, madeIn: dir })).state).toBe('ok');
    // The same on a share, where one answer serves every folder on it.
    world.mounts = [root, nas()];
    expect((await health.folderHealth({ label: '"SAN"', path: gone })).state).toBe('missing');
    expect((await health.folderHealth(san())).state).toBe('ok');
  });
});

describe('readAnswer', () => {
  it('goes by the figures, whatever a search on the way was not let into', () => {
    expect(health.readAnswer("4096 1000 400\nfind: '/mnt/x/lost+found': Permission denied")).toEqual({ state: 'ok', totalBytes: 4_096_000, freeBytes: 1_638_400 });
    expect(health.readAnswer("4096 1000 400\ndd: failed to open '/mnt/x/a': Invalid argument").state).toBe('ok');
  });

  it('tells one bad spot from a file system that is gone', () => {
    expect(health.readAnswer("4096 1000 400\ndd: error reading '/mnt/x/a': Input/output error").state).toBe('ok');
    expect(health.readAnswer("4096 1000 400\nfind: '/mnt/x': Input/output error").state).toBe('broken');
    expect(health.readAnswer("stat: cannot read file system information for '/mnt/x': Input/output error").state).toBe('broken');
  });

  it('takes anything else for silence', () => {
    expect(health.readAnswer('').state).toBe('silent');
    expect(health.readAnswer("stat: cannot read file system information for '/mnt/x': Host is down").state).toBe('silent');
  });
});

describe('diskModes', () => {
  it('opens a disk to others only on NFS, where libvirt is nobody', async () => {
    expect(await health.diskModes(dir)).toMatchObject({ folder: 0o770, file: 0o660, onNfs: false });
    world.mounts = [root, nas()];
    expect(await health.diskModes(dir)).toMatchObject({ folder: 0o771, file: 0o664, onNfs: true });
  });
});
