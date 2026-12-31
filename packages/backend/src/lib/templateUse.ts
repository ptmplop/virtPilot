// What stands in the way of taking a template away, in words.
//
// A disk holds only what has changed since its template, and names that file by its whole path. In a
// folder on a NAS there can be disks of VMs this host has never heard of, and nobody can tell from
// here whether they mean this very file or one at the same path on a host of their own. So this
// host's VMs are a reason to refuse, and the others a reason to ask.

export interface TemplateUser {
  /** The VM's name, or for one this host doesn't know the folder its disk is in. */
  name: string;
  /** `kept`: deleted from this host with its disks kept. `unknown`: another host's, or an earlier installation's. */
  as: 'vm' | 'kept' | 'unknown';
}

export type TakenAway = 'deleted' | 'moved' | 'replaced';

/** Names for a sentence: all of up to `most`, and of more than that how many are left out. */
export const listed = (names: readonly string[], most = 6): string => (names.length > most ? `${names.slice(0, most - 1).join(', ')} and ${names.length - most + 1} more` : names.join(', '));

/** Why a template can't go, or null if it can. `ask`: whoever asked may know better, and can have it done anyway. */
export function whyNotFree(filename: string, toBe: TakenAway, users: readonly TemplateUser[]): { words: string; ask: boolean } | null {
  const ours = users.filter((user) => user.as !== 'unknown');
  if (ours.length > 0) {
    const names = ours.map((user) => (user.as === 'kept' ? `${user.name}, deleted with its disks kept` : user.name));
    const one = ours.length === 1;
    const first = ours.every((user) => user.as === 'vm') ? `Delete ${one ? 'that VM' : 'those VMs'} first.`
      : ours.every((user) => user.as === 'kept') ? `Delete ${one ? 'its' : 'their'} disks first, on the Storage page.`
      : 'Delete those VMs first, and the kept disks on the Storage page.';
    return {
      words: `"${filename}" can't be ${toBe}: ${one ? '1 VM is' : `${ours.length} VMs are`} built on it (${listed(names)}). ${one ? 'Its disk holds' : 'Their disks hold'} only what has changed since, and can't be read without it. ${first}`,
      ask: false,
    };
  }
  if (users.length === 0) return null;
  const folders = listed(users.map((user) => user.name), 3);
  const [who, disks] = users.length === 1 ? ['a VM that this host doesn\'t know has a disk', 'the disk'] : [`${users.length} VMs that this host doesn't know have disks`, 'the disks'];
  const words = `"${filename}" was not ${toBe}: ${who} built on it, or on a file with the same path on another host (${folders}). Without that file ${disks} can't be read.`;
  // Under a disk, another file in its place is worse than none. Deleting it asks, and leaves its place free.
  return toBe === 'replaced' ? { words: `${words} If it can go all the same, delete it first.`, ask: false } : { words, ask: true };
}
