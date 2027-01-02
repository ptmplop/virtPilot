// The layers a VM's disks are made of: making one, finding out what every one of
// them is for, and merging or deleting those that are for nothing any more.
//
// Everything here is worked out afresh from the images and the definitions, not
// from what an earlier step meant to leave behind. So whatever was cut short, or
// left by an older version, is put right the next time. And nothing is deleted
// unless everything that could read it has been read.

import fs from 'fs/promises';
import path from 'path';
import { setTimeout as sleep } from 'timers/promises';
import type { TraceEntry } from './traceService.js';
import { isImage, parseDomainDisks, type DomainDisk } from '../lib/domainDisks.js';
import { assertRoom } from '../lib/diskRoom.js';
import { withDiskSource } from '../lib/domainEdits.js';
import { stripBackingStores } from '../lib/hostdevXml.js';
import { conflict, failureOf, HttpError } from '../lib/httpError.js';
import { foldable, isPassingLayer, layerTarget, madeByUs, readIn, unread, type Fold, type ImageTree } from '../lib/snapshotChain.js';
import type { SnapshotRecord } from '../lib/snapshotXml.js';
import { isKeptOut } from '../lib/storageErrors.js';
import { assertCanWriteBeside, backingOf, chainOf, fileExists, mayBeThere } from './diskChain.js';
import { ALL_DAY, asFile, assertMemoryNotSaved, changeDefinition, readDefinitions, virsh, type Definitions } from './domain.js';
import { qemuImg } from './safeExec.js';
import { readSnapshot, readSnapshots } from './snapshotRecords.js';
import { identityOf, listDiskLocationsForVm } from './storageDirService.js';
import { makeImage, vmFolders } from './storageService.js';

/**
 * Starts a new layer on an image, beside it, and returns the file. Its name is the one asked for,
 * or that with a number after it if there is a file of that name: whatever that is, it may be a disk.
 */
export async function makeLayer(on: { source: string; format: string }, name: string, trace?: TraceEntry[]): Promise<string> {
  const folder = path.dirname(on.source);
  await assertCanWriteBeside(on.source, "This kind of snapshot makes a new file beside each disk. A clone of this VM has its disks in VirtPilot's own folder.");
  for (let n = 1; ; n++) {
    const file = path.join(folder, n === 1 ? `${name}.qcow2` : `${name}-${n}.qcow2`);
    if (await fileExists(file)) continue;
    await makeImage(file, () => qemuImg(['create', '-f', 'qcow2', '-F', on.format, '-b', on.source, file], { timeout: 60_000, trace }));
    return file;
  }
}

/** Deletes layers that were made for something that then didn't happen, unless it did after all. */
export async function dropLayers(vmUuid: string, files: readonly string[]): Promise<void> {
  if (files.length === 0) return;
  try {
    // A command that was given up on may still have been carried out.
    const { now, saved } = await readDefinitions(vmUuid);
    const inUse = new Set([...now, ...saved].flatMap((disk) => [disk.source, ...disk.under]));
    for (const file of files.filter((f) => !inUse.has(f))) await fs.unlink(file);
  } catch (err) {
    console.warn(`[layers] Left behind: ${files.join(', ')} (${failureOf(err).error})`);
  }
}

// ─── What reads what ─────────────────────────────────────────────────────────

const images = (disks: readonly DomainDisk[]): DomainDisk[] => disks.filter(isImage);
/** What of a disk's chain is the VM's own: its layers and what they are on. That leaves out a template, as no layer is made on one. */
const ownIn = (chain: readonly string[], vmUuid: string): string[] => chain.filter((_, i) => i === 0 || layerTarget(chain[i - 1], vmUuid));

/**
 * A snapshot with the images it was really taken of. Each of its layers was started on one of them
 * and says so itself. libvirt's record may name an older one: see `forget` in snapshotService, which
 * keeps that from happening, as nothing did before 2.18.0.
 */
export async function asTaken(snapshot: SnapshotRecord): Promise<SnapshotRecord> {
  let { domainXml } = snapshot;
  for (const { target, file } of snapshot.layers) {
    const disk = snapshot.disks.find((d) => d.target === target);
    const image = disk && await backingOf(file).catch((err: unknown) => {
      if (err instanceof HttpError && err.status === 409) return null; // tidied up since
      throw err;
    });
    if (image && image !== path.normalize(disk.source) && await mayBeThere(image)) domainXml = withDiskSource(domainXml, target, image);
  }
  return domainXml === snapshot.domainXml ? snapshot : { ...snapshot, domainXml, disks: parseDomainDisks(domainXml) };
}

/** Has libvirt's records say what the snapshots were taken of, too. Before a layer is deleted, as it may be all that tells. */
export async function putRecordsRight(vmUuid: string, snapshots: readonly SnapshotRecord[], trace: TraceEntry[]): Promise<void> {
  for (const snap of snapshots) {
    const wrong = (await asTaken(snap)).disks.filter((disk) => snap.disks.some((d) => d.target === disk.target && d.source !== disk.source));
    if (wrong.length === 0) continue;
    const { xml } = await readSnapshot(vmUuid, snap.name);
    const right = wrong.reduce((all, disk) => withDiskSource(all, disk.target, disk.source), xml);
    await asFile(right, (file) => virsh(['snapshot-create', vmUuid, file, '--redefine'], trace));
  }
}

/**
 * The files on record as a VM's disks, each with all it is read through. That includes those it has no
 * disk on now: detached ones, and the layer that the newest data of one is in which it lost when it went
 * back to an older snapshot (`keepLost`).
 */
async function onRecord(vmUuid: string): Promise<string[][]> {
  const names = new Set((await listDiskLocationsForVm(vmUuid)).map((loc) => loc.diskFilename));
  const files = (await vmFolders(vmUuid)).flatMap(({ folder, files: all }) => all.filter((name) => names.has(name)).map((name) => path.join(folder, name)));
  return Promise.all(files.map((source) => chainOf({ source, format: 'qcow2' }, { asFarAsThere: true, evenIfClosed: true })));
}

/** Where VirtPilot may not look it can have made no layer either, and so has nothing to delete. */
async function namesIn(folder: string): Promise<string[]> {
  return fs.readdir(folder).catch((err: NodeJS.ErrnoException) => {
    if (isKeptOut(folder, err.code)) return [];
    throw err;
  });
}

/**
 * Every image of a VM and what each is read through, for finding out what can go once only these
 * snapshots are left. Throws if any of it can't be read: without it, what it needs would be deleted.
 */
async function treeOf(vmUuid: string, definitions: Definitions, records: readonly SnapshotRecord[]): Promise<ImageTree> {
  const snapshots = await Promise.all(records.map(asTaken));
  const current = images(definitions.live ? definitions.now : definitions.saved);
  const isCurrent = new Set(current.map((disk) => disk.source));
  // What it starts with next, where that differs, is as much in use as what it runs with.
  // A snapshot kept inside an image is no reason to leave that image alone, only to keep it.
  const holding = new Set(snapshots.filter((snap) => snap.layers.length === 0).flatMap((snap) => images(snap.disks)).map((disk) => disk.source));
  const next = images(definitions.saved).filter((disk) => !isCurrent.has(disk.source));

  const disks = await Promise.all(current.map(async (disk) => ({ target: disk.target, chain: await chainOf(disk, { evenIfClosed: true }) })));
  const afterwards = await Promise.all(next.map((disk) => chainOf(disk, { evenIfClosed: true })));
  // By name, as a folder can have two paths.
  const attached = new Set([...disks.map(({ chain }) => chain), ...afterwards].flat().map((file) => path.basename(file)));
  const kept = [
    ...afterwards,
    ...(await Promise.all(snapshots.filter((snap) => snap.layers.length > 0).map(chainsOf))).flat(),
    ...(await onRecord(vmUuid)).filter(([file]) => !attached.has(path.basename(file))),
  ];

  // Besides these, its own folders hold nothing but its own files.
  const own = new Set([...disks.map(({ chain }) => chain), ...kept].flatMap((chain) => ownIn(chain, vmUuid)));
  const layers = new Set<string>();
  const targets = new Set(current.map((disk) => disk.target));
  const look = (folder: string, names: readonly string[], allOurs: boolean) => {
    for (const name of names) {
      const target = layerTarget(name, vmUuid);
      if (allOurs || target) own.add(path.join(folder, name));
      // One of a disk the VM no longer has is left: that disk may be all that is in it.
      if (target && targets.has(target)) layers.add(path.join(folder, name));
    }
  };
  const looked = new Set<string>();
  for (const { folder, files } of await vmFolders(vmUuid)) {
    look(folder, files, true);
    looked.add(folder);
  }
  for (const folder of new Set([...own].map((file) => path.dirname(file)))) {
    if (!looked.has(folder)) look(folder, await namesIn(folder), false);
  }
  return { disks, kept, holding, own, layers: [...layers] };
}

/** What a snapshot goes back to, disk by disk. */
async function chainsOf(snapshot: SnapshotRecord): Promise<string[][]> {
  return Promise.all(images(snapshot.disks).map((disk) => chainOf(disk, { evenIfClosed: true }).catch((err: unknown) => {
    if (!(err instanceof HttpError)) throw err;
    throw new HttpError(err.status, `The snapshot "${snapshot.name}" can't be read. ${err.message}`, err);
  })));
}

/** Refuses, in words, if what a VM's disks are made of can't be made out right now. Changes nothing. */
export async function assertLayersReadable(vmUuid: string, snapshots: readonly SnapshotRecord[]): Promise<void> {
  await treeOf(vmUuid, await readDefinitions(vmUuid), snapshots);
}

/**
 * Every file a VM and these snapshots are read through, and the layers the snapshots started: what of
 * it nothing reads once something has changed is VirtPilot's to delete. What can't be read is left
 * out, and so stays.
 */
export async function filesOf(vmUuid: string, snapshots: readonly SnapshotRecord[]): Promise<string[]> {
  const { now, saved } = await readDefinitions(vmUuid);
  const disks = images([...now, ...saved, ...(await Promise.all(snapshots.map((snap) => asTaken(snap).catch(() => snap)))).flatMap((snap) => snap.disks)]);
  const chains = await Promise.all([...new Map(disks.map((disk) => [disk.source, disk])).values()].map((disk) => chainOf(disk, { asFarAsThere: true }).catch(() => [disk.source])));
  return [...chains.flat(), ...snapshots.flatMap((snap) => snap.layers.map(({ file }) => file))];
}

/**
 * What a VM's disk is made of, as far as it can be read: the image it was before its snapshots, every layer they
 * started on that, and what the image is built on itself. `beside` are all files there that go by the name of a layer
 * of this VM's: some may be copies that somebody made.
 */
export async function partsOf(disk: DomainDisk, vmUuid: string, snapshots: readonly SnapshotRecord[]): Promise<{ image: string; layers: string[]; beside: string[]; under: string[] }> {
  const chain = await chainOf(disk, { asFarAsThere: true, evenIfClosed: true });
  const own = ownIn(chain, vmUuid);
  const image = own[own.length - 1];
  const layers = own.slice(0, -1);
  const folder = path.dirname(image);
  const beside = (await namesIn(folder)).map((name) => path.join(folder, name)).filter((file) => layerTarget(file, vmUuid) && file !== image);
  // With several snapshots there are some it isn't on right now. One on another image is of a disk the VM has let go of,
  // and what is newest of that disk is in it.
  for (const file of madeByUs(beside, snapshots.flatMap((snap) => snap.layers.map((layer) => layer.file)))) {
    if (layers.includes(file)) continue;
    const its = await chainOf({ source: file, format: 'qcow2' }, { asFarAsThere: true, evenIfClosed: true }).catch(() => []);
    if (ownIn(its, vmUuid).includes(image)) layers.push(file);
  }
  return { image, layers, beside, under: chain.slice(own.length) };
}

/** The name of another file on record that is built on this one, if there is any. */
export async function builtOn(vmUuid: string, file: string): Promise<string | undefined> {
  const it = await identityOf(file);
  for (const [top, ...under] of await onRecord(vmUuid)) {
    for (const base of under) if (await identityOf(base) === it) return path.basename(top);
  }
  return undefined;
}

/** Refuses to replace these disks, or to keep them without the VM, while another file on record is built on one: see `keepLost`. */
export async function assertNothingBuiltOn(vmUuid: string, disks: readonly DomainDisk[]): Promise<void> {
  for (const disk of images(disks)) {
    for (const image of ownIn(await chainOf(disk, { asFarAsThere: true, evenIfClosed: true }), vmUuid)) {
      const other = await builtOn(vmUuid, image);
      if (other) throw conflict(`The disk file ${other} is built on this VM's disk ${disk.target}, and can't be read without it as it is now. Delete that file on the Disks tab first.`);
    }
  }
}

/** Every file the VM's definitions, snapshots and other disk files are read through, each with one thing that needs it. */
export async function imagesInUse(vmUuid: string): Promise<Map<string, string>> {
  const { now, saved } = await readDefinitions(vmUuid);
  const using = new Map<string, string>();
  const add = async (disks: readonly DomainDisk[], who: (disk: DomainDisk) => string) => {
    for (const disk of images(disks)) {
      for (const file of using.has(disk.source) ? [] : await chainOf(disk, { evenIfClosed: true })) if (!using.has(file)) using.set(file, who(disk));
    }
  };
  await add([...now, ...saved], (disk) => `the disk ${disk.target}`);
  for (const snap of await readSnapshots(vmUuid)) await add((await asTaken(snap)).disks, () => `the snapshot "${snap.name}"`);
  for (const [file, ...under] of await onRecord(vmUuid)) {
    for (const base of under) if (!using.has(base)) using.set(base, `the disk file ${path.basename(file)}`);
  }
  return using;
}

// ─── Merging ─────────────────────────────────────────────────────────────────

/** Drops libvirt's own note of what a VM's disks are layered on. Out of date, it stops the next start: see startDomain. */
export async function forgetCachedChain(nameOrId: string): Promise<void> {
  await changeDefinition(nameOrId, stripBackingStores).catch((err: unknown) => {
    // Not worth stopping for, but it must not vanish either.
    console.warn(`[vm] could not drop the cached disk chain of ${nameOrId}: ${failureOf(err).error}`);
  });
}

/**
 * Has a running VM go on with the image a layer of its disk is being merged into, once that has all of it.
 *
 * It looks for itself. `virsh blockcommit --wait` waits to be told, and a libvirt older than 12.10 can stop
 * telling anybody anything for as long as one process waits for it to, so that one merge after the other
 * would hang, and with it all else that VM is asked (https://gitlab.com/libvirt/libvirt/-/commit/d6c09bf5).
 */
async function goOnBelow(vmUuid: string, { target, base }: Fold, trace: TraceEntry[]): Promise<void> {
  const until = Date.now() + ALL_DAY;
  let refused = 0;
  for (let pause = 50; Date.now() < until; pause = Math.min(pause * 2, 1_000)) {
    await sleep(pause);
    const seen = await readDefinitions(vmUuid).catch((err: unknown) => {
      if (failureOf(err).status === 404) throw err;
      return null;  // libvirt is busy, or being restarted. QEMU copies on without it.
    });
    if (!seen) continue;
    const disk = seen.now.find((d) => d.target === target);
    if (!seen.live || !disk) throw conflict('The VM is not running.');
    if (disk.merging === 'copying') continue;
    if (!disk.merging) {
      if (disk.source === base) return;  // It had heard after all.
      // Given up, mostly for want of room, and libvirt says nothing of why.
      await assertRoom(path.dirname(base), 1);
      throw new HttpError(500, 'QEMU stopped before everything was copied.');
    }
    try {
      await virsh(['blockjob', vmUuid, target, '--pivot'], trace, ALL_DAY);
      return;
    } catch (err) {
      // libvirt does one thing at a time for a VM, and turns away what has waited half a minute for its turn.
      if (++refused === 5) throw err;
    }
  }
  throw new HttpError(504, 'It was still being copied after a whole day.');
}

async function fold(vmUuid: string, { live, now, memorySaved }: Definitions, step: Fold, trace: TraceEntry[]): Promise<void> {
  const { target, top, base, through } = step;
  if (live) {
    // One that was under way when VirtPilot was last stopped goes on for ever, with nobody left to end
    // it, and QEMU has one job a disk at a time. What it has copied already is copied again.
    if (now.some((disk) => disk.target === target && disk.merging)) await virsh(['blockjob', vmUuid, target, '--abort'], trace, 120_000);
    await virsh(['blockcommit', vmUuid, target, '--active', '--top', top, '--base', base], trace, ALL_DAY);
    await goOnBelow(vmUuid, step, trace).catch(async (err: unknown) => {
      // Everything is in the layer still. Left behind, the job would be in the way of what this disk is asked next.
      await virsh(['blockjob', vmUuid, target, '--abort'], trace, 120_000).catch(() => undefined);
      throw err;
    });
    return;
  }
  assertMemoryNotSaved({ memorySaved });
  // The layer stays whole on top of what it was merged into, so the VM can read either until the
  // definition has been changed, and nothing is lost if this stops half way.
  await qemuImg(['commit', '-d', ...(through.length > 0 ? ['-b', base] : []), top], { timeout: ALL_DAY, trace });
  await changeDefinition(vmUuid, (xml) => withDiskSource(xml, target, base), trace);
  // Started between the two it runs on the layer still, and what it writes there would be missing at its next start.
  const after = await readDefinitions(vmUuid);
  if (!after.live || !after.now.some((disk) => disk.target === target && disk.source === top)) return;
  await changeDefinition(vmUuid, (xml) => withDiskSource(xml, target, top), trace);
  await fold(vmUuid, after, step, trace);
}

/**
 * Merges every layer that nothing needs apart any more, and deletes those nothing reads: of what is
 * read now, and of `were`, the files of a snapshot that has just gone or a state just left (`filesOf`).
 * The VM may be running. Returns what could not be done, in words: the VM's disks are whole either
 * way, and it is tried again next time. The caller holds the VM.
 */
export async function mergeLayers(vmUuid: string, snapshots: readonly SnapshotRecord[], trace: TraceEntry[], were: readonly string[] = []): Promise<string | null> {
  const problems: string[] = [];
  try {
    const definitions = await readDefinitions(vmUuid);
    const before = await treeOf(vmUuid, definitions, snapshots);
    for (const step of foldable(before)) {
      try {
        await fold(vmUuid, definitions, step, trace);
      } catch (err) {
        problems.push(`${step.target}: ${failureOf(err).error}`);
      }
    }
    // From what is there now, not from what was meant to be: a merge that failed has left the VM on its layers.
    const after = await treeOf(vmUuid, await readDefinitions(vmUuid), snapshots);
    // One can be named after another disk than the one it was merged into, if it was attached again.
    const layers = [...new Set([...after.layers, ...before.disks.flatMap(({ chain }) => chain).filter((file) => layerTarget(file, vmUuid))])];
    const leftovers = unread({ ...after, layers }, [...readIn(before), ...were, ...snapshots.flatMap((snap) => snap.layers.map(({ file }) => file))]);
    if (leftovers.length > 0) await putRecordsRight(vmUuid, snapshots, trace);
    for (const file of leftovers) {
      await fs.rm(file, { force: true });
      trace.push({ cmd: `rm ${file}`, stdout: '', stderr: '', exitCode: 0 });
    }
  } catch (err) {
    problems.push(failureOf(err).error);
  }
  await forgetCachedChain(vmUuid);
  return problems.length > 0 ? problems.join(' ') : null;
}

/**
 * Merges a VM's disks into one file each, but for one that another file on record is built on: see
 * `assertNothingBuiltOn`. Refuses if a merge fails, as what follows would lose what is still in a layer.
 */
export async function mergeEverything(vmUuid: string, trace: TraceEntry[]): Promise<void> {
  const problem = await mergeLayers(vmUuid, [], trace, await filesOf(vmUuid, await readSnapshots(vmUuid)));
  if (problem) throw conflict(`The layers this VM's snapshots left could not be merged into its disks. ${problem}`);
}

/**
 * Merges what could not be merged earlier. Refuses if it still can't and a VM is left writing to what
 * a backup or a clone that was cut short made: everything that goes by the name of a disk's file comes
 * after this, as a backup does. What a deleted snapshot left only takes up room. The caller holds the VM.
 */
export async function settleLayers(vmUuid: string, trace: TraceEntry[]): Promise<void> {
  const definitions = await readDefinitions(vmUuid);
  const writtenTo = [...definitions.now, ...definitions.saved].map((disk) => disk.source);
  if (!writtenTo.some((file) => layerTarget(file, vmUuid))) return;
  const snapshots = await readSnapshots(vmUuid);
  const wasCutShort = writtenTo.some((file) => isPassingLayer(file, vmUuid));
  if (!wasCutShort) {
    // A snapshot that can't be read any more is no reason to have no backups either.
    const steps = await treeOf(vmUuid, definitions, snapshots).then(foldable, (err: unknown) => {
      console.warn(`[layers] What the disks of ${vmUuid} are made of can't be told: ${failureOf(err).error}`);
      return [];
    });
    if (steps.length === 0) return;
  }
  const problem = await mergeLayers(vmUuid, snapshots, trace);
  if (!problem) return;
  if (wasCutShort) throw conflict(`An earlier backup or clone of this VM was cut short, and what it left could not be merged into its disks. ${problem}`);
  console.warn(`[layers] What a deleted snapshot of ${vmUuid} left could still not be merged into its disks: ${problem}`);
}
