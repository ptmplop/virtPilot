// Which folders on the host can hold VirtPilot's files, and which can't because
// something else is there, or because the service or its VMs could never use them.

import path from 'path';

/** What VirtPilot keeps in a storage folder, one subfolder each. The same names wherever it is, so the layout reads the same over SSH. */
export const SUBFOLDERS = { templates: 'templates', isos: 'isos', vmDisks: 'vms' } as const;

const isIn = (inner: string, outer: string): boolean => inner === outer || inner.startsWith(outer === '/' ? '/' : `${outer}/`);

// Chowning or filling one of these breaks the host, and a typo is all it takes.
const SYSTEM = new Set(['/', '/etc', '/usr', '/bin', '/sbin', '/lib', '/lib64', '/boot', '/dev', '/proc', '/sys', '/run', '/var', '/var/lib']);
// systemd gives the service its own empty view of the first three, and a /tmp of its own.
const HIDDEN = ['/home', '/root', '/run/user'];
const TEMPORARY = ['/tmp', '/var/tmp'];

export interface TakenPaths {
  /** Folders already registered, where they really are. */
  registered: ReadonlyArray<{ name: string; path: string }>;
  /** VirtPilot's own folders, with what each is for. Nothing goes in one, and none goes in a storage folder's subfolders. */
  own: ReadonlyArray<{ path: string; holds: string }>;
}

/**
 * Why a folder can't be used, or null. `real` is where it is with every symbolic link followed,
 * as two names for one place would each delete the other's files.
 */
export function whyNotAStorageFolder(real: string, taken: TakenPaths): string | null {
  // In every definition, log and command this folder ends up in, one of these means something else.
  if (/["'<>&\\\x00-\x1f\x7f]/.test(real)) return 'must not contain quotes, <, >, &, a backslash or control characters';
  if (SYSTEM.has(real)) return 'is one of the system\'s own folders';
  if (HIDDEN.some((dir) => isIn(real, dir))) return 'can\'t be in /home, /root or /run/user: the VirtPilot service is not allowed to see them';
  if (TEMPORARY.some((dir) => isIn(real, dir))) return 'can\'t be in /tmp or /var/tmp, which are emptied by themselves';

  const inside = (outer: string) => Object.values(SUBFOLDERS).some((sub) => isIn(real, `${outer}/${sub}`));
  const holds = (inner: string) => Object.values(SUBFOLDERS).some((sub) => isIn(inner, path.join(real, sub)));
  for (const { path: own, holds: what } of taken.own) {
    if (isIn(real, own) || holds(own)) return `overlaps ${own}, where VirtPilot keeps ${what}`;
  }
  for (const { name, path: other } of taken.registered) {
    if (real === other) return `is already registered, as "${name}"`;
    if (inside(other)) return `is inside "${name}", among the files VirtPilot keeps there`;
    if (holds(other)) return `holds "${name}" in one of the folders VirtPilot would use here`;
  }
  return null;
}

/** One folder on the way to a file, and who may pass through it. */
export interface PathStep { path: string; mode: number; gid: number }

/**
 * The first folder on the way that a VM can't get past, or null. qemu's user is in VirtPilot's
 * group. On an NFS share libvirt itself is nobody, and only what everyone may do counts.
 */
export function closedToVms(steps: readonly PathStep[], gid: number, onNfs: (dir: string) => boolean): string | null {
  const shut = steps.find((step) => !(step.mode & 0o001) && (onNfs(step.path) || !(step.gid === gid && step.mode & 0o010)));
  return shut?.path ?? null;
}
