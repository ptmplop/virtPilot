import { describe, it, expect } from 'vitest';
import { askedAs, deepestHolding, isNfs, mountOf, parseFstab, parseMountInfo } from './mountInfo.js';

const SAMPLE = [
  '29 1 253:0 / / rw,relatime shared:1 - ext4 /dev/mapper/ubuntu--vg-ubuntu--lv rw',
  '36 29 0:32 / /run rw,nosuid,nodev shared:5 - tmpfs tmpfs rw,size=26371664k',
  '90 29 253:4 / /mnt/qa-iscsi rw,relatime shared:49 - ext4 /dev/mapper/mpatha-part1 rw,stripe=1024',
  '95 29 0:55 / /mnt/qa-nfs rw,relatime shared:51 - nfs4 127.0.0.1:/srv/qa-nfs rw,vers=4.2,hard',
  '97 29 8:1 / /mnt/two\\040words ro,relatime - xfs /dev/sdb1 rw',
  '99 29 8:2 / /mnt/broken rw,relatime - ext4 /dev/sdc1 ro,errors=remount-ro',
  '101 29 0:60 / /mnt/auto rw,relatime shared:60 - autofs systemd-1 rw,fd=51',
  '102 101 0:61 / /mnt/auto rw,relatime shared:61 - nfs4 nas:/data rw',
  'nonsense',
  '',
].join('\n');

describe('parseMountInfo', () => {
  const mounts = parseMountInfo(SAMPLE);

  it('reads each mount and leaves out what it cannot read', () => {
    expect(mounts).toHaveLength(8);
    expect(mounts[2]).toEqual({ mountPoint: '/mnt/qa-iscsi', fsType: 'ext4', source: '/dev/mapper/mpatha-part1', readOnly: false });
  });

  it('puts spaces back in a mount point', () => {
    expect(mounts[4].mountPoint).toBe('/mnt/two words');
  });

  it('sees read-only from the mount and from the file system', () => {
    expect(mounts[4].readOnly).toBe(true);
    expect(mounts[5].readOnly).toBe(true);
    // "errors=remount-ro" on a healthy file system is an option, not a state.
    expect(parseMountInfo('1 0 8:2 / /m rw - ext4 /dev/sdc1 rw,errors=remount-ro')[0].readOnly).toBe(false);
  });
});

describe('mountOf', () => {
  const mounts = parseMountInfo(SAMPLE);

  it('takes the deepest mount that holds the path', () => {
    expect(mountOf(mounts, '/mnt/qa-nfs/vms/x/disk.qcow2')?.fsType).toBe('nfs4');
    expect(mountOf(mounts, '/mnt/qa-nfs')?.fsType).toBe('nfs4');
    expect(mountOf(mounts, '/var/lib/virtpilot')?.mountPoint).toBe('/');
  });

  it('does not take a folder for a mount that only starts the same way', () => {
    expect(mountOf(mounts, '/mnt/qa-nfs-other/x')?.mountPoint).toBe('/');
  });

  it('takes the later of two mounts on the same spot', () => {
    expect(mountOf(mounts, '/mnt/auto/x')?.fsType).toBe('nfs4');
  });

  it('has nothing to say without a list', () => {
    expect(mountOf([], '/mnt')).toBeNull();
  });
});

describe('what kind of file system it is', () => {
  it('knows NFS by either name', () => {
    expect(isNfs('nfs')).toBe(true);
    expect(isNfs('nfs4')).toBe(true);
    expect(isNfs('ext4')).toBe(false);
    expect(isNfs(undefined)).toBe(false);
  });

  it('tells what has to be read from from what has a server to ask', () => {
    const as = (fsType: string, mountPoint = '/mnt/x') => askedAs({ fsType, mountPoint });
    for (const fsType of ['nfs4', 'cifs', 'fuse.glusterfs', 'autofs', 'something-new']) expect(as(fsType)).toBe('share');
    for (const fsType of ['ext4', 'xfs', 'btrfs', 'zfs']) expect(as(fsType)).toBe('disk');
    expect(as('tmpfs')).toBeNull();
  });

  it('does not ask the root disk anything', () => {
    expect(askedAs({ fsType: 'ext4', mountPoint: '/' })).toBeNull();
    expect(askedAs({ fsType: 'nfs4', mountPoint: '/' })).toBeNull();
  });
});

describe('parseFstab', () => {
  const FSTAB = [
    '# <file system> <mount point> <type> <options> <dump> <pass>',
    '/dev/disk/by-id/dm-uuid-LVM-x / ext4 defaults 0 1',
    '/swap.img\tnone\tswap\tsw\t0\t0',
    'nas:/export/vms   /mnt/nas/   nfs4   _netdev,nofail,hard 0 0',
    'UUID=1234 /mnt/two\\040words xfs defaults',
    '/dev/sdz1 /mnt/sometimes ext4 noauto,user 0 0',
    '#nas:/old /mnt/old nfs4 defaults 0 0',
    '',
  ].join('\n');

  it('lists what is always mounted, and leaves out swap, comments, the root and what is mounted by hand', () => {
    expect(parseFstab(FSTAB)).toEqual(['/mnt/nas', '/mnt/two words']);
  });

  it('finds the one a folder is on', () => {
    const points = ['/mnt/nas', '/mnt/nas/deep', '/srv'];
    expect(deepestHolding(points, '/mnt/nas/deep/vms')).toBe('/mnt/nas/deep');
    expect(deepestHolding(points, '/mnt/nas')).toBe('/mnt/nas');
    expect(deepestHolding(points, '/mnt/nasty')).toBeNull();
  });
});
