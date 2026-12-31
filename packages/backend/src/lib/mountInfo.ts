// What is mounted where, read from the kernel's own list. That read touches no
// file system, so it answers at once even when a network share has stopped
// answering, which is exactly when it is needed.

import fs from 'fs';

export interface Mount {
  mountPoint: string;
  fsType: string;
  source: string;
  readOnly: boolean;
}

// The kernel writes a space, tab, newline and backslash in a path as \040 and so on.
function unescape(field: string): string {
  return field.replace(/\\([0-7]{3})/g, (_m, octal: string) => String.fromCharCode(parseInt(octal, 8)));
}

/** Parses /proc/self/mountinfo. Lines it can't read are left out. */
export function parseMountInfo(text: string): Mount[] {
  const mounts: Mount[] = [];
  for (const line of text.split('\n')) {
    // 36 35 98:0 /root /mount/point rw,noatime shared:1 - ext4 /dev/sda1 rw,errors=remount-ro
    const [before, after] = line.split(' - ');
    const left = before?.split(' ') ?? [];
    const right = after?.split(' ') ?? [];
    if (left.length < 6 || right.length < 2) continue;
    // Either half can say it: the mount was made read-only, or the file system became so after an error.
    const readOnly = [left[5], right[2] ?? ''].some((options) => options.split(',').includes('ro'));
    mounts.push({ mountPoint: unescape(left[4]), fsType: right[0], source: unescape(right[1]), readOnly });
  }
  return mounts;
}

const holds = (mountPoint: string, p: string): boolean =>
  mountPoint === '/' || p === mountPoint || p.startsWith(`${mountPoint}/`);

/** The mount a path is on: the deepest one that holds it, and of two on the same spot the later, which hides the earlier. */
export function mountOf(mounts: readonly Mount[], absPath: string): Mount | null {
  let best: Mount | null = null;
  for (const m of mounts) {
    if (holds(m.mountPoint, absPath) && (!best || m.mountPoint.length >= best.mountPoint.length)) best = m;
  }
  return best;
}

export function readMounts(): Mount[] {
  try {
    return parseMountInfo(fs.readFileSync('/proc/self/mountinfo', 'utf8'));
  } catch {
    return [];
  }
}

/**
 * Where /etc/fstab says something is always mounted. A folder at one of these with nothing mounted
 * there is on the wrong disk, even if VirtPilot has never seen it right.
 */
export function parseFstab(text: string): string[] {
  return text.split('\n').flatMap((line) => {
    const [source, mountPoint, type, options = ''] = line.trim().split(/\s+/);
    if (!source || source.startsWith('#') || !mountPoint?.startsWith('/') || type === 'swap') return [];
    if (options.split(',').includes('noauto')) return [];
    const point = unescape(mountPoint);
    return point === '/' ? [] : [point.replace(/\/+$/, '')];
  });
}

export function readFstab(): string[] {
  try {
    return parseFstab(fs.readFileSync('/etc/fstab', 'utf8'));
  } catch {
    return [];
  }
}

/** The deepest of some mount points that holds a path. */
export function deepestHolding(mountPoints: readonly string[], absPath: string): string | null {
  return mountPoints.filter((point) => holds(point, absPath)).sort((a, b) => b.length - a.length)[0] ?? null;
}

export const isNfs = (fsType: string | undefined): boolean => fsType === 'nfs' || fsType === 'nfs4';

const ON_A_DISK = new Set(['ext2', 'ext3', 'ext4', 'xfs', 'btrfs', 'zfs', 'f2fs', 'jfs', 'reiserfs', 'bcachefs', 'vfat', 'exfat', 'ntfs3']);
const IN_MEMORY = new Set(['tmpfs', 'ramfs', 'overlay', 'squashfs', 'iso9660']);

/**
 * What has to be asked to find out whether a mounted volume answers. A share: how full it is, which
 * its server has to say. A disk: something that is on it, as the kernel knows by heart how full it is,
 * and behind iSCSI or Fibre Channel a disk is another machine too. Nothing: the host's root disk,
 * without which nobody would be here to ask, and what is in memory.
 */
export function askedAs({ mountPoint, fsType }: Pick<Mount, 'mountPoint' | 'fsType'>): 'share' | 'disk' | null {
  if (mountPoint === '/' || IN_MEMORY.has(fsType)) return null;
  return ON_A_DISK.has(fsType) ? 'disk' : 'share';
}
