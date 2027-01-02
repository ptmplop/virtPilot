// What to do with a VM's image files when one of its disk-only snapshots goes.
//
// Taking a snapshot leaves the image as it was and puts a new layer on it for
// what the VM writes next. Going back to a snapshot puts another layer on the
// old image, beside the first. So the files are a tree, not a line, and which
// of them can be folded together or deleted depends on what every remaining
// snapshot still reads.

import path from 'path';

/** What a VM's disks and its remaining snapshots are read through, as it is right now. */
export interface ImageTree {
  /** Each of the VM's disks: the image it writes to, then everything under it. */
  disks: ReadonlyArray<{ target: string; chain: readonly string[] }>;
  /** The same for the image each remaining snapshot goes back to. */
  kept: ReadonlyArray<readonly string[]>;
  /** Images with a snapshot kept inside them. One can have more merged into it, but it can't go itself. */
  holding: ReadonlySet<string>;
  /** This VM's own image files. A template is not one: other VMs read it. */
  own: ReadonlySet<string>;
  /** The files among them that go by a layer's name. */
  layers: readonly string[];
}

/** Layers to merge into the image under them, `top` being what the VM writes to now. */
export interface Fold { target: string; top: string; base: string; through: string[] }

export function foldable({ disks, kept, holding, own }: ImageTree): Fold[] {
  const needed = new Set(kept.flat());
  return disks.flatMap(({ target, chain }): Fold[] => {
    // Down through every image that is this VM's alone and no snapshot goes back to.
    let depth = 0;
    while (depth + 1 < chain.length && !holding.has(chain[depth]) && own.has(chain[depth + 1]) && !needed.has(chain[depth + 1])) depth++;
    // Nor from an image a snapshot goes back to, which would change it.
    return depth > 0 && !needed.has(chain[0]) ? [{ target, top: chain[0], base: chain[depth], through: chain.slice(1, depth) }] : [];
  });
}

/** Every image this tree is read through. */
export const readIn = ({ disks, kept, holding }: ImageTree): string[] => [...disks.flatMap(({ chain }) => chain), ...kept.flat(), ...holding];

/**
 * Layers that nothing reads. Of the tree as it is, and never as it will be once something has been
 * merged: the merge may fail, and then what it was to make superfluous is the VM's disk.
 *
 * `were` is what was read until just now or is on record as a snapshot's. Any other file is left, as
 * it may be a copy somebody made or put back by hand, unless its name is one only VirtPilot gives.
 *
 * By their names, which have the VM's UUID in them: a folder that is a link, or is mounted in two
 * places, shows each file twice, and the one with the other path is the same file.
 */
export function unread(tree: ImageTree, were: Iterable<string>): string[] {
  const read = new Set(readIn(tree).map((file) => path.basename(file)));
  return madeByUs(tree.layers, were).filter((file) => !read.has(path.basename(file)));
}

/** Of files that go by a layer's name, those that are VirtPilot's to delete: the ones it knows of, and any by a name that only it gives. */
export function madeByUs(files: readonly string[], known: Iterable<string>): string[] {
  const names = new Set([...known].map((file) => path.basename(file)));
  return files.filter((file) => names.has(path.basename(file)) || GENERATED.test(path.basename(file)));
}

/** For going back to a snapshot, and for a copy of a running VM's disks. A snapshot's own layer is named after it, by a person. */
const GENERATED = /^[0-9a-f-]{36}-[a-z]{2,6}-(?:revert-\d{13}|vpbk-\d{8}T\d{6}Z-[0-9a-f]{6}|vpclone-[0-9a-z]{8,9})\.qcow2$/;

/**
 * Which of a VM's disks a layer belongs to, from its name: `<uuid>-vda-<snapshot>.qcow2`,
 * `<uuid>-vda-revert-<time>.qcow2`, or `<uuid>-vda-vpbk-<id>.qcow2` for one a backup or a clone had
 * the VM write to while it copied. Null for anything else, which is never deleted as a leftover.
 */
export function layerTarget(file: string, vmUuid: string): string | null {
  const m = path.basename(file).match(/^([0-9a-f-]{36})-([a-z]{2,6})-(.+)\.qcow2$/);
  return m && m[1] === vmUuid.toLowerCase() ? m[2] : null;
}

/** One of the passing layers. They are gone again when the copy is done, so one that isn't was left by a copy that was cut short. */
export const isPassingLayer = (file: string, vmUuid: string): boolean => layerTarget(file, vmUuid) !== null && /^.{37}[a-z]{2,6}-(?:vpbk|vpclone)-/.test(path.basename(file));
