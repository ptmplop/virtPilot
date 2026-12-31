// Something long is being done to a VM's disks: a move, a merge, a restore, a
// copy. Meanwhile some things can't happen to it, and are refused in words
// rather than left to go wrong. One thing at a time holds a VM.

import { conflict, type HttpError } from '../lib/httpError.js';

/**
 * What a hold can keep from happening: a start, anything that reads or writes its disks as a whole
 * (snapshots, clones, moves, backups, adding and detaching), a change to the rest of its saved
 * definition, and its deletion.
 */
export type Held = 'start' | 'disks' | 'definition' | 'delete';
const EVERYTHING: readonly Held[] = ['start', 'disks', 'definition', 'delete'];

interface Hold { why: string; keeps: readonly Held[] }
const holds = new Map<string, Hold>();

/** `why` finishes a sentence: "That has to wait: its disk is being moved." Null if something has it already. */
export function holdVm(uuid: string, why: string, keeps: readonly Held[] = EVERYTHING): (() => void) | null {
  const id = uuid.toLowerCase();
  if (holds.has(id)) return null;
  const hold = { why, keeps };
  holds.set(id, hold);
  return () => { if (holds.get(id) === hold) holds.delete(id); };
}

/** Why this can't be done to a VM right now, or undefined if it can. */
export function heldBecause(uuid: string, doing: Held): string | undefined {
  const hold = holds.get(uuid.toLowerCase());
  return hold?.keeps.includes(doing) ? hold.why : undefined;
}

export const mustWait = (uuid: string): HttpError => conflict(`That has to wait: ${holds.get(uuid.toLowerCase())?.why ?? 'something else is being done to this VM'}.`);

/** Does something with a VM held, or refuses if something else has it. */
export async function whileHolding<T>(uuid: string, why: string, keeps: readonly Held[], work: () => Promise<T>): Promise<T> {
  const release = holdVm(uuid, why, keeps);
  if (!release) throw mustWait(uuid);
  try {
    return await work();
  } finally {
    release();
  }
}

export const HOLD_EVERYTHING = EVERYTHING;
/** For what works on the disks of a VM that is off. Its definition can change meanwhile, and is read again at the end. */
export const HOLD_DISKS: readonly Held[] = ['start', 'disks', 'delete'];
/** For what only needs nobody else to touch its disks, and doesn't mind the VM running. */
export const HOLD_FROM_CHANGE: readonly Held[] = ['disks', 'delete'];
