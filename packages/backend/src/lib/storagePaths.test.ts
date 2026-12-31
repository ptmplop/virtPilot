import { describe, it, expect } from 'vitest';
import { closedToVms, whyNotAStorageFolder, type TakenPaths } from './storagePaths.js';

const taken: TakenPaths = {
  registered: [{ name: 'Local', path: '/var/lib/virtpilot' }, { name: 'SAN', path: '/mnt/san/vp' }],
  own: [
    { path: '/var/lib/virtpilot/cloud-init', holds: 'its cloud-init files' },
    { path: '/mnt/san/backups', holds: 'its backups' },
    { path: '/usr/local/virtpilot', holds: 'its own program' },
  ],
};
const why = (p: string) => whyNotAStorageFolder(p, taken);

describe('whyNotAStorageFolder', () => {
  it('takes a folder of its own, beside or inside another', () => {
    for (const p of ['/mnt/nas', '/mnt/san/other', '/var/lib/virtpilot/extra', '/mnt/san', '/srv', '/srv/my disks']) expect(why(p)).toBeNull();
  });

  it('refuses the system\'s own folders, and those the service can\'t see or that empty themselves', () => {
    for (const p of ['/', '/var/lib', '/etc']) expect(why(p)).toMatch(/system's own/);
    for (const p of ['/home', '/home/bob/vms', '/root/x', '/run/user/1000/x']) expect(why(p)).toMatch(/not allowed to see/);
    for (const p of ['/tmp', '/tmp/vms', '/var/tmp/x']) expect(why(p)).toMatch(/emptied/);
    expect(why('/homes/vms')).toBeNull();
  });

  it('refuses the same place twice, by its other name too, as it is given where that really is', () => {
    expect(why('/mnt/san/vp')).toBe('is already registered, as "SAN"');
  });

  it('refuses one among another\'s files, either way round', () => {
    expect(why('/mnt/san/vp/vms')).toMatch(/inside "SAN"/);
    expect(why('/mnt/san/vp/templates/deep')).toMatch(/inside "SAN"/);
    expect(whyNotAStorageFolder('/data', { registered: [{ name: 'Inner', path: '/data/isos/x' }], own: [] })).toMatch(/holds "Inner"/);
  });

  it('refuses to mix with VirtPilot\'s own files', () => {
    expect(why('/var/lib/virtpilot/cloud-init/x')).toMatch(/cloud-init files/);
    expect(why('/mnt/san/backups')).toMatch(/its backups/);
    expect(whyNotAStorageFolder('/mnt/b', { registered: [], own: [{ path: '/mnt/b/vms', holds: 'its backups' }] })).toMatch(/its backups/);
  });

  it('refuses characters that mean something else in a definition', () => {
    for (const p of ['/mnt/a"b', "/mnt/a'b", '/mnt/a&b', '/mnt/<x>', '/mnt/a\\b', '/mnt/a\nb']) expect(why(p)).toMatch(/must not contain/);
  });
});

describe('closedToVms', () => {
  const steps = (...list: Array<[string, number, number]>) => list.map(([path, mode, gid]) => ({ path, mode, gid }));
  const local = () => false;
  const OURS = 988;

  it('lets them through what everyone or VirtPilot\'s group may pass', () => {
    expect(closedToVms(steps(['/', 0o755, 0], ['/mnt', 0o755, 0], ['/mnt/x', 0o750, OURS]), OURS, local)).toBeNull();
  });

  it('names the folder that shuts them out', () => {
    expect(closedToVms(steps(['/', 0o755, 0], ['/srv/deep', 0o700, 0], ['/srv/deep/x', 0o770, OURS]), OURS, local)).toBe('/srv/deep');
    expect(closedToVms(steps(['/mnt/x', 0o760, OURS]), OURS, local)).toBe('/mnt/x');
  });

  it('counts only what everyone may do on a share', () => {
    const nfs = (dir: string) => dir.startsWith('/mnt/nas');
    expect(closedToVms(steps(['/mnt', 0o755, 0], ['/mnt/nas', 0o770, OURS]), OURS, nfs)).toBe('/mnt/nas');
    expect(closedToVms(steps(['/mnt/nas', 0o771, OURS]), OURS, nfs)).toBeNull();
  });
});
