// A VM's snapshots: taking, restoring, deleting and exporting them, and the
// passing layer a running VM writes to while a backup or a clone reads what is
// under it.
//
// A UEFI VM's snapshots are of its disks alone. Each starts a new layer on every
// disk, and the image that was written to until then is what it goes back to. A
// BIOS VM's are kept inside the image, with the memory of a running guest: see
// insideSnapshots. A VM never has both kinds: going back to one inside an image
// rewrites the very image that the other kind's layers stand on.
//
// A VM made with another tool can have disks that VirtPilot may not open while it
// is off. What is root's is handed over first (openDisks), and with the rest the
// work inside an image is left to libvirt.
//
// Whatever could stop a restore is found out while the VM is still as it was.
// What becomes of the files afterwards is worked out by imageLayers.

import fs from 'fs/promises';
import path from 'path';
import type { VmSnapshot } from '../types.js';
import { type TraceEntry, formatTrace } from './traceService.js';
import { isImage, type DomainDisk } from '../lib/domainDisks.js';
import { withDiskSource, withoutDiscs } from '../lib/domainEdits.js';
import { domainFirmware, parseHostdevs, portableHostdevXml, stripHostdevs } from '../lib/hostdevXml.js';
import { badRequest, conflict, failureOf, HttpError, ifClosed, notFound } from '../lib/httpError.js';
import { arrivingName } from '../lib/moveFile.js';
import { hasMemory, insideRecordXml, withParent, type SnapshotRecord } from '../lib/snapshotXml.js';
import { escapeXml, validateSnapshotName, validateVmUuid } from '../lib/validate.js';
import { assertCopiesFit } from './copyRoom.js';
import * as deviceService from './deviceService.js';
import { chainOf, fileExists, openDisks } from './diskChain.js';
import { assertTemplateFree } from './diskUseService.js';
import { ALL_DAY, asFile, assertMemoryNotSaved, changeDefinition, defineXml, getVmXml, getWholeXml, isLive, needVm, readDefinitions, virsh, type Definitions } from './domain.js';
import { thawIfFrozen, whileQuiet } from './guestAgent.js';
import { asTaken, assertLayersReadable, dropLayers, filesOf, forgetCachedChain, makeLayer, mergeLayers, settleLayers } from './imageLayers.js';
import { dropInRunning, dropInside, goBackInside, keeps, snapshotsInside, takeInside, takenFor, type InsideSnapshot } from './insideSnapshots.js';
import { stopTracking } from './libvirtBackupService.js';
import { qemuImg } from './safeExec.js';
import { currentSnapshot, namesOf, readSnapshot, readSnapshots } from './snapshotRecords.js';
import * as storageDirService from './storageDirService.js';
import { openToQemu } from './storageHealth.js';
import * as storageService from './storageService.js';
import { missingDiscs } from './vmDisks.js';
import { HOLD_DISKS, HOLD_EVERYTHING, HOLD_FROM_CHANGE, whileHolding } from './vmHold.js';
import { nicSourceExists, powerOff, startDomain } from './vmService.js';

const usesLayers = (snap: SnapshotRecord): boolean => snap.layers.length > 0;
const isQcow2 = (disk: DomainDisk): boolean => isImage(disk) && disk.format === 'qcow2';
const qcow2In = (disks: readonly DomainDisk[]): string[] => disks.filter(isQcow2).map((disk) => disk.source);
/** A qcow2 image that is in no file VirtPilot could work on: on a block device, or named by a pool of libvirt's. Snapshots inside it are left to libvirt. */
const isElsewhere = (disk: DomainDisk): boolean => disk.device === 'disk' && disk.format === 'qcow2' && !isImage(disk);
/** With the images under each: a merge brings back one of those, and what it still kept track of with it. */
const allQcow2In = async (disks: readonly DomainDisk[]): Promise<string[]> =>
  (await Promise.all(disks.filter(isQcow2).map((disk) => chainOf(disk).catch(ifClosed([disk.source]))))).flat();
const NEXT_IS_FULL = 'Its next backup will be a full one, as this leaves no record of what has changed since the last.';

// ─── Listing ─────────────────────────────────────────────────────────────────

/** Oldest first. Throws if libvirt can't say. A size that can't be read is left out. */
export async function listSnapshots(vmUuid: string): Promise<VmSnapshot[]> {
  const records = await readSnapshots(vmUuid);
  const inside = new Map<string, Promise<InsideSnapshot[]>>();
  const memoryIn = (file: string, name: string): Promise<number> => {
    if (!inside.has(file)) inside.set(file, snapshotsInside(file));
    return inside.get(file)!.then((found) => found.find((snap) => snap.name === name)?.memory ?? 0);
  };
  const writtenTo = async (file: string): Promise<number> => {
    await storageDirService.assertFileReady(file);
    return (await fs.stat(file)).size;
  };
  return Promise.all(records.map(async (snap): Promise<VmSnapshot> => {
    const sizes = await Promise.all((usesLayers(snap)
      ? snap.layers.map(({ file }) => writtenTo(file))
      : snap.disks.filter(isQcow2).map((disk) => memoryIn(disk.source, snap.name))).map((size) => size.catch(() => 0)));
    const sizeBytes = sizes.reduce((sum, size) => sum + size, 0);
    return {
      name: snap.name,
      createdAt: snap.createdAt,
      vmState: snap.state,
      ...(snap.description ? { description: snap.description } : {}),
      ...(sizeBytes > 0 ? { sizeBytes } : {}),
    };
  }));
}

// ─── Starting layers ─────────────────────────────────────────────────────────

export interface StartedLayers {
  /** What each disk was in until now, which nothing writes to any more, and what the VM writes to instead. */
  disks: Array<{ target: string; base: string; layer: string }>;
  /** Disks that can't have a layer, being no qcow2 image. */
  leftOut: string[];
  /** The guest had flushed its file systems and stopped writing. */
  quiet: boolean;
}

/**
 * Starts a new layer on every disk at the same moment. The layers are made here and not by libvirt,
 * which leaves those of a stopped VM to root alone, where nothing could ever merge or delete them.
 */
async function startLayers(vmUuid: string, name: string, how: readonly string[], trace: TraceEntry[]): Promise<StartedLayers> {
  const { live, now, saved, others } = await readDefinitions(vmUuid);
  const all = live ? now : saved;
  const able = all.filter(isQcow2);
  const leftOut = [...all.filter((disk) => disk.device === 'disk' && !able.includes(disk)).map((disk) => disk.target), ...others];
  if (able.length === 0) throw conflict("None of this VM's disks is a qcow2 image in a file, which this snapshot needs.");

  const disks: StartedLayers['disks'] = [];
  try {
    for (const disk of able) disks.push({ target: disk.target, base: disk.source, layer: await makeLayer(disk, `${vmUuid}-${disk.target}-${name}`, trace) });
    const command = ['snapshot-create-as', vmUuid, name, ...how, '--disk-only', '--atomic', '--reuse-external',
      // virsh splits this at commas, and takes two for one that is meant.
      ...disks.flatMap(({ target, layer }) => ['--diskspec', `${target},file=${layer.replace(/,/g, ',,')},snapshot=external`]),
      ...[...all.filter((disk) => !able.includes(disk)).map((disk) => disk.target), ...others].flatMap((target) => ['--diskspec', `${target},snapshot=no`])];
    // Never given up on: libvirt would carry on and use layers that had just been deleted.
    const take = () => virsh(command, trace, ALL_DAY);
    const quiet = live ? (await whileQuiet(vmUuid, take)).quiet : (await take(), false);
    for (const { layer } of disks) await openToQemu(layer);
    return { disks, leftOut, quiet };
  } catch (err) {
    await dropLayers(vmUuid, disks.map(({ layer }) => layer));
    throw err;
  } finally {
    await forgetCachedChain(vmUuid);
  }
}

/** For a copy of a running VM's disks: they stand still until `endCopyLayers`. The caller holds the VM. */
export const startCopyLayers = (vmUuid: string, label: string, trace: TraceEntry[]): Promise<StartedLayers> =>
  startLayers(vmUuid, label, ['--no-metadata'], trace);

/** Merges back what the VM wrote during a copy. Returns what went wrong, in words: it is tried again before the next copy or snapshot. */
export const endCopyLayers = async (vmUuid: string, trace: TraceEntry[]): Promise<string | null> => mergeLayers(vmUuid, await readSnapshots(vmUuid), trace);

// ─── Taking one ──────────────────────────────────────────────────────────────

/**
 * Whether a VM's next snapshot is of its disks alone. libvirt can't keep one inside an image for a
 * VM with UEFI, nor for a running one with a PCI device passed through: it would have to save the
 * device's memory too, which VFIO refuses.
 */
async function takesLayers(vmUuid: string, records: readonly SnapshotRecord[], { live, now, saved }: Definitions): Promise<boolean> {
  if (records.some(usesLayers) || domainFirmware(await getVmXml(vmUuid)) === 'uefi') return true;
  const hasPci = await deviceService.hasPciPassthrough(vmUuid);
  const allQcow2 = (live ? now : saved).filter((disk) => disk.device === 'disk').every((disk) => disk.format === 'qcow2');
  if (allQcow2 && !hasPci) return false;
  if (records.length === 0) return true;
  if (live) {
    throw conflict(`This VM's snapshots are kept inside its disk, and libvirt can't take one of those while it runs ${hasPci ? 'with a PCI device passed through' : 'with a disk that is not a qcow2 image'}. Shut the VM down to take a snapshot.`);
  }
  return false;
}

function checkDescription(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  // eslint-disable-next-line no-control-regex
  if (typeof raw !== 'string' || raw.length > 512 || /[\x00-\x1f\x7f]/.test(raw)) throw badRequest('The description must be one line of at most 512 characters.');
  return raw.trim();
}

/** Refuses a name that something else inside the images goes by, which QEMU would replace or take it for. */
async function assertNameFree(images: readonly string[], name: string): Promise<void> {
  if (/^\d+$/.test(name)) throw badRequest("This VM's snapshots are kept inside its disk, where QEMU gives each one a number. Choose a name that is more than a number, so that it can't take one for another.");
  for (const image of images) {
    if (await keeps(image, name).catch(ifClosed(false))) throw conflict(`There is a snapshot called "${name}" in ${path.basename(image)} that libvirt has no record of. Choose another name.`);
  }
}

/** Puts a snapshot on record, or changes what is there, as the one the VM is at. */
const tellLibvirt = (vmUuid: string, xml: string, trace: TraceEntry[]): Promise<string> =>
  asFile(xml, (file) => virsh(['snapshot-create', vmUuid, file, '--redefine', '--current'], trace));

const targetList = (targets: readonly string[]): string => targets.join(targets.length === 2 ? ' and ' : ', ');

export async function createSnapshot(vmUuidRaw: string, nameRaw: unknown, descriptionRaw?: unknown): Promise<{ output: string; warning?: string }> {
  const vmUuid = validateVmUuid(vmUuidRaw);
  const name = validateSnapshotName(nameRaw);
  if (/^(?:vpbk|vpclone)-/.test(name)) throw badRequest(`A snapshot's name can't start with "${name.split('-')[0]}-", which VirtPilot uses itself.`);
  const description = checkDescription(descriptionRaw);
  await needVm(vmUuid);
  return whileHolding(vmUuid, 'a snapshot of it is being taken', HOLD_EVERYTHING, async () => {
    const trace: TraceEntry[] = [];
    await openDisks((await readDefinitions(vmUuid)).saved, trace);
    await settleLayers(vmUuid, trace);
    const records = await readSnapshots(vmUuid);
    if (records.some((snap) => snap.name === name)) throw conflict(`This VM already has a snapshot called "${name}".`);
    const definitions = await readDefinitions(vmUuid);
    if (!definitions.live) assertMemoryNotSaved(definitions);
    const layered = await takesLayers(vmUuid, records, definitions);
    const disks = definitions.live ? definitions.now : definitions.saved;
    for (const image of qcow2In(disks)) await storageDirService.assertFileReady(image, { toRead: false });
    if (!layered) await assertNameFree(qcow2In(disks), name);
    const how = description ? ['--description', description] : [];
    const warnings: string[] = [];
    // With the VM off, libvirt refuses a snapshot while its incremental backups keep track of changes.
    if (!definitions.live && await stopTracking(vmUuid, await allQcow2In(definitions.saved))) warnings.push(NEXT_IS_FULL);
    if (layered) {
      const { leftOut } = await startLayers(vmUuid, name, how, trace);
      if (leftOut.length > 0) warnings.push(`${targetList(leftOut)} ${leftOut.length === 1 ? 'is not a qcow2 image in a file, so it is' : 'are not qcow2 images in files, so they are'} not in this snapshot, and will not change when it is restored.`);
    } else if (definitions.live) {
      // With the memory, and so with nothing left for the guest to flush. A freeze would be saved too,
      // and the guest would come back frozen.
      await virsh(['snapshot-create-as', vmUuid, name, ...how, '--atomic'], trace, ALL_DAY);
    } else {
      const inIt = disks.filter(isQcow2);
      const record = insideRecordXml({
        name, description, createdAt: new Date(), parent: await currentSnapshot(vmUuid), domainXml: await getWholeXml(vmUuid),
        targets: inIt.map((disk) => disk.target), others: [...disks.filter((disk) => !inIt.includes(disk)).map((disk) => disk.target), ...definitions.others],
      });
      const libvirtDoes = disks.some(isElsewhere) || await takeInside(qcow2In(disks), name, trace).then(() => false, ifClosed(true));
      if (libvirtDoes) await virsh(['snapshot-create-as', vmUuid, name, ...how, '--atomic'], trace, ALL_DAY);
      else {
        await tellLibvirt(vmUuid, record, trace).catch(async (err: unknown) => {
          await dropInside(qcow2In(disks), name, trace);
          throw err;
        });
      }
    }
    return { output: formatTrace(trace), ...(warnings.length > 0 ? { warning: warnings.join(' ') } : {}) };
  });
}

// ─── Deleting one ────────────────────────────────────────────────────────────

/**
 * Drops a snapshot's record, and leaves every file as it is.
 *
 * libvirt goes by its own way of deleting one all the same, which merges its files: it has every
 * snapshot after it go back to the image this one does, an older state than theirs (measured on 10.0).
 * So those are put after the one before it first, and by then nothing comes after it. With the VM off,
 * libvirt refuses that too while incremental backups keep track of changes. Returns what that costs.
 */
async function forget(vmUuid: string, going: SnapshotRecord, all: readonly SnapshotRecord[], trace: TraceEntry[]): Promise<string[]> {
  const after = usesLayers(going) ? all.filter((snap) => snap.parent === going.name) : [];
  const { live, saved } = await readDefinitions(vmUuid);
  const notes = after.length > 0 && !live && await stopTracking(vmUuid, await allQcow2In(saved)) ? [NEXT_IS_FULL] : [];
  for (const next of after) {
    const { xml } = await readSnapshot(vmUuid, next.name);
    await asFile(withParent(xml, going.parent), (file) => virsh(['snapshot-create', vmUuid, file, '--redefine'], trace)).catch((err: unknown) => {
      const { status, error } = failureOf(err);
      throw new HttpError(status, `"${going.name}" was not deleted, as libvirt could not keep "${next.name}" without it. ${error}`, err);
    });
  }
  await virsh(['snapshot-delete', vmUuid, '--snapshotname', going.name, '--metadata'], trace);
  return notes;
}

/** `metadataOnly` forgets the snapshot and leaves every file as it is. */
export async function deleteSnapshot(vmUuidRaw: string, name: string, opts: { metadataOnly?: boolean } = {}): Promise<{ output: string; warning?: string; note?: string }> {
  const vmUuid = validateVmUuid(vmUuidRaw);
  await needVm(vmUuid);
  return whileHolding(vmUuid, 'one of its snapshots is being deleted', HOLD_DISKS, async () => {
    const trace: TraceEntry[] = [];
    const records = await readSnapshots(vmUuid);
    const going = records.find((snap) => snap.name === name);
    if (!going) throw notFound('Snapshot not found');
    const rest = records.filter((snap) => snap !== going);

    if (opts.metadataOnly) {
      const notes = await forget(vmUuid, going, records, trace);
      return { output: formatTrace(trace), ...(notes.length > 0 ? { note: notes.join(' ') } : {}) };
    }

    await openDisks((await readDefinitions(vmUuid)).saved, trace);
    if (!usesLayers(going)) {
      await settleLayers(vmUuid, trace);
      const { live, now, saved } = await readDefinitions(vmUuid);
      const disks = live ? now : saved;
      const [images, elsewhere] = [qcow2In(disks), disks.some(isElsewhere)];
      // In none of them it is only a record: its image was moved or replaced since.
      if (live) {
        if (elsewhere || (await Promise.all(images.map((image) => keeps(image, name).catch(ifClosed(true))))).includes(true)) await dropInRunning(vmUuid, name, trace);
      } else if (elsewhere || await dropInside(images, name, trace).then(() => false, ifClosed(true))) {
        await virsh(['snapshot-delete', vmUuid, '--snapshotname', name], trace, ALL_DAY);
        return { output: formatTrace(trace) };
      }
      await forget(vmUuid, going, records, trace);
      return { output: formatTrace(trace) };
    }

    // While its storage is away nothing can be tidied up, and it is better asked again than half done.
    // An image that is gone for good must not keep the record for ever, though.
    await assertLayersReadable(vmUuid, rest).catch((err: unknown) => {
      if (!(err instanceof HttpError) || err.status === 503) throw err;
    });
    const were = await filesOf(vmUuid, records);
    // The record first: with the files half merged it would still say that it can be restored.
    const notes = await forget(vmUuid, going, records, trace);
    const problem = await mergeLayers(vmUuid, rest, trace, were);
    if (problem) {
      return { output: formatTrace(trace), warning: `The snapshot is deleted, but its files could not be merged, so its space is not free yet. ${problem} It is tried again with the next snapshot or backup.` };
    }
    const left = await Promise.all(going.layers.map(({ file }) => fileExists(file).catch(() => false)));
    const newer = rest.filter((snap) => snap.createdAt >= going.createdAt);
    if (left.includes(true) && newer.length > 0) notes.unshift(`Its space is freed when ${namesOf(newer)} ${newer.length === 1 ? 'is' : 'are'} deleted too.`);
    return { output: formatTrace(trace), ...(notes.length > 0 ? { note: notes.join(' ') } : {}) };
  });
}

// ─── Going back to one ───────────────────────────────────────────────────────

/**
 * A snapshot's NICs on what is no longer on this host. Nothing keeps a network for a snapshot's
 * sake, and libvirt won't start a VM with a NIC on one that has gone.
 */
async function nicsWithoutNetwork(domainXml: string): Promise<Array<{ mac: string; source: string; type: string }>> {
  const nics = [...domainXml.matchAll(/<interface\b[^>]*\btype=['"]([^'"]+)['"][^>]*>[\s\S]*?<\/interface>/g)].flatMap(([block, type]) => {
    const mac = block.match(/<mac\s+address=['"]([^'"]+)['"]/)?.[1];
    // A running VM's definition names both the network and its bridge, in that order, and the network is what counts.
    const source = block.match(/<source\s[^>]*\bnetwork=['"]([^'"]+)['"]/)?.[1] ?? block.match(/<source\s[^>]*\b(?:bridge|dev)=['"]([^'"]+)['"]/)?.[1];
    return mac && source ? [{ mac: mac.toLowerCase(), source, type }] : [];
  });
  const present = await Promise.all(nics.map((nic) => nicSourceExists(nic.source)));
  return nics.filter((_, i) => !present[i]);
}

/** A snapshot's definition with these NICs still in the guest and connected to nothing. */
export function unplugNicsInXml(xml: string, macs: readonly string[]): string {
  return xml.replace(/<interface\b[^>]*>[\s\S]*?<\/interface>/g, (block) => {
    const mac = block.match(/<mac\s+address=['"]([^'"]+)['"]/)?.[1]?.toLowerCase();
    if (!mac || !macs.includes(mac)) return block;
    return block
      .replace(/<interface\b[^>]*>/, "<interface type='ethernet'>")
      .replace(/\s*<source\s[^>]*\/>/, '')
      .replace(/\s*<target\s[^>]*\/>/, '');
  });
}

/** Put a VM's saved definition back to exactly these passed-through devices. */
async function keepDevices(vmUuid: string, devices: ReturnType<typeof parseHostdevs>, trace: TraceEntry[]): Promise<void> {
  await changeDefinition(vmUuid, (xml) => {
    const ids = (list: ReturnType<typeof parseHostdevs>) => list.map((h) => h.xml).join('\n');
    if (ids(parseHostdevs(xml)) === ids(devices)) return xml;
    const { xml: bare } = stripHostdevs(xml);
    // Without their old guest slots: the snapshot's definition may have something else there.
    const portable = devices.map((h) => portableHostdevXml(h.xml)).join('\n');
    return portable ? bare.replace(/<\/devices>/, () => `${portable}\n  </devices>`) : bare;
  }, trace);
}

/** Refuses if an image that a snapshot goes back to is gone, or is built on one that is. */
async function assertImagesThere(record: SnapshotRecord): Promise<void> {
  for (const disk of record.disks.filter(isImage)) {
    await chainOf(disk).catch((err: unknown) => {
      if (!(err instanceof HttpError)) throw err;
      throw new HttpError(err.status, `"${record.name}" can't be restored now, and the VM was left as it is. ${err.message}`);
    });
  }
}

/** The same for one kept inside the images. Returns the disks that have been moved since, and where they are. */
async function findImages(record: SnapshotRecord, current: readonly DomainDisk[]): Promise<Array<{ target: string; file: string }>> {
  const moved: Array<{ target: string; file: string }> = [];
  // Of a closed one there is only the record to go by.
  const isIn = (image: string) => keeps(image, record.name).catch(ifClosed(true));
  for (const disk of record.disks.filter(isQcow2)) {
    if (await isIn(disk.source)) continue;
    const now = current.find((d) => d.target === disk.target && isQcow2(d));
    if (!now || now.source === disk.source || !await isIn(now.source)) {
      throw conflict(`"${record.name}" can't be restored, and the VM was left as it is: the snapshot is not in ${disk.source} any more.`);
    }
    moved.push({ target: disk.target, file: now.source });
  }
  return moved;
}

/** Refuses if QEMU, asked for this snapshot by name as it is for one with memory, would bring back another. */
async function assertNotMistaken(images: readonly string[], name: string): Promise<void> {
  for (const image of images) {
    const other = takenFor(name, await snapshotsInside(image).catch(ifClosed([])));
    if (!other) continue;
    throw conflict(`"${name}" can't be restored while there is also "${other.name}", and the VM was left as it is: that one is number ${name} inside the disk, ` +
      `so QEMU would bring it back in place of this one. Delete "${other.name}" first, or make a template of "${name}".`);
  }
}

/** Starts a VM again that was stopped for something that then failed. Says what the VM is left as, for the end of that message. */
async function startAgain(vmUuid: string, trace: TraceEntry[]): Promise<string> {
  try {
    if (!isLive((await needVm(vmUuid)).status)) await startDomain(vmUuid, trace, { holding: true });
    return 'The VM was left as it was.';
  } catch (err) {
    return `The VM is off, and did not start again: ${failureOf(err).error}`;
  }
}

/**
 * Keeps the disks a VM loses by going back to a snapshot from before they were added, and says so. What
 * was last written to one can be in a layer, while another snapshot needs its own file as it was. That
 * goes on record as a file of its own then: nothing else would tell what is in it. Returns the words.
 */
async function keepLost(vmUuid: string, lost: readonly DomainDisk[]): Promise<string[]> {
  return Promise.all(lost.map(async ({ target, source }) => {
    const why = `${target} was added to this VM after the snapshot, so it is not attached any more.`;
    const name = path.basename(source);
    try {
      const at = await storageDirService.holding(source);
      if (at?.purpose === 'vmDisks' && source === path.join(storageDirService.getVmDisksSubdir(at.dir), vmUuid, name)) {
        await storageDirService.recordDiskLocation(vmUuid, name, at.dir.id);
        return `${why} Its file is kept, and can be attached again on the Disks tab: ${name}.`;
      }
    } catch (err) {
      console.warn(`[snapshots] ${source} could not be put on record: ${failureOf(err).error}`);
    }
    return `${why} Its file is kept: ${source}.`;
  }));
}

export async function revertSnapshot(vmUuidRaw: string, name: string): Promise<{ output: string; warning?: string }> {
  const vmUuid = validateVmUuid(vmUuidRaw);
  await needVm(vmUuid);
  return whileHolding(vmUuid, `it is being put back to its snapshot "${name}"`, HOLD_EVERYTHING, async () => {
    const trace: TraceEntry[] = [];
    const warnings: string[] = [];
    const found = await readSnapshot(vmUuid, name);
    const { xml } = found;
    const record = await asTaken(found.record);
    const { live, now, saved, memorySaved } = await readDefinitions(vmUuid);
    const withMemory = hasMemory(record);
    const open = () => openDisks([...saved, ...record.disks], trace);
    await open();

    // Everything that could stop it, ahead of anything that stops the VM.
    const moved = usesLayers(record) ? (await assertImagesThere(record), []) : await findImages(record, live ? now : saved);
    const inIt = usesLayers(record) ? [] : record.disks.filter(isQcow2).map((disk) => moved.find(({ target }) => target === disk.target)?.file ?? disk.source);
    // All of them, as with one put back and the next refused the VM would be neither as it was nor as it is to be.
    for (const image of inIt) await storageDirService.assertFileReady(image, { toRead: false });
    if (withMemory) await assertNotMistaken(inIt, name);
    const discs = await missingDiscs(record.disks);
    const discsOnUsb = record.disks.filter((disk) => disk.bus === 'usb' && discs.includes(disk.source)).map((disk) => disk.source);
    if (withMemory && discsOnUsb.length > 0) {
      throw conflict(`The guest goes on from where it was, with a disc in its CD drive on USB that is not there any more: ${discsOnUsb.join(', ')}. Put the file back, and then try again.`);
    }
    const gone = await nicsWithoutNetwork(record.domainXml);
    // Passed-through devices are the host's hardware, not the VM's state: a snapshot from before a GPU
    // was attached must not take it away, and one from before it moved to another VM must not hand it back.
    const devices = parseHostdevs(await getWholeXml(vmUuid));
    // The images are about to hold what they held then, which no backup since knows of. QEMU won't
    // even load a snapshot inside an image that it keeps track of.
    const images = [...qcow2In(live ? now : saved), ...qcow2In(record.disks), ...moved.map(({ file }) => file)];
    const lost = (live ? now : saved).filter((disk) => isImage(disk) && !record.disks.some(({ target }) => target === disk.target));
    const were = usesLayers(record) ? await filesOf(vmUuid, await readSnapshots(vmUuid)) : [];
    const stopTrackingIt = async () => {
      // Root's again, those of another tool, now that the VM has stopped.
      await open();
      if (await stopTracking(vmUuid, images)) warnings.push(NEXT_IS_FULL);
    };
    // Under the name it has now: libvirt refuses a VM's own UUID under any other, and a rename since
    // the snapshot changes nothing inside it.
    const { name: currentName } = await needVm(vmUuid);
    const definitionOn = (files: ReadonlyArray<{ target: string; file: string }>): string => files.reduce(
      (all, { target, file }) => withDiskSource(all, target, file),
      withoutDiscs(record.domainXml, discs).replace(/<name>[^<]*<\/name>/, () => `<name>${escapeXml(currentName)}</name>`),
    );
    const memoryGone = 'The memory it was stopped with is gone, so it boots when it next starts.';
    const nowOff = (err: unknown): HttpError => {
      const { status, error } = failureOf(err);
      return new HttpError(status, `${error}${live ? ' The VM was stopped for this and is off now.' : memorySaved ? ` ${memoryGone}` : ''}`);
    };
    const leftOff = async (): Promise<string> =>
      memorySaved && !(await needVm(vmUuid)).memorySaved ? `Its disks were left as they were. ${memoryGone}` : 'The VM was left as it was.';

    if (usesLayers(record)) {
      const layers: Array<{ target: string; file: string }> = [];
      try {
        const stamp = Date.now();
        for (const { target } of record.layers) {
          const disk = record.disks.find((d) => d.target === target);
          if (disk) layers.push({ target, file: await makeLayer(disk, `${vmUuid}-${target}-revert-${stamp}`, trace) });
        }
        await powerOff(vmUuid, trace);
        await stopTrackingIt();
        await defineXml(definitionOn(layers), trace);
      } catch (err) {
        await dropLayers(vmUuid, layers.map(({ file }) => file));
        const { status, error } = failureOf(err);
        throw new HttpError(status, `${error} ${live ? await startAgain(vmUuid, trace) : await leftOff()}`);
      }
    } else {
      // The record too, as libvirt goes by it for one with memory. It won't take it with a drive on another bus.
      const fixed = moved.reduce((all, { target, file }) => withDiskSource(all, target, file), withoutDiscs(xml, discs.filter((disc) => !discsOnUsb.includes(disc))));
      if (withMemory) {
        // The guest in the memory has the NIC, so that can't be left out, and libvirt won't bring it back
        // on a network that has gone: on a tap connected to nothing it comes back as it was.
        const plugged = unplugNicsInXml(fixed, gone.map((nic) => nic.mac));
        if (plugged !== xml) await asFile(plugged, (file) => virsh(['snapshot-create', vmUuid, file, '--redefine'], trace));
        await powerOff(vmUuid, trace);
        try {
          await stopTrackingIt();
          await virsh(['snapshot-revert', vmUuid, '--snapshotname', name, '--force'], trace, ALL_DAY);
        } catch (err) {
          throw nowOff(err);
        }
      } else {
        const before = await getWholeXml(vmUuid);
        await powerOff(vmUuid, trace);
        try {
          await stopTrackingIt();
          await defineXml(definitionOn(moved), trace);
          try {
            if (record.disks.some(isElsewhere) || await goBackInside(inIt, name, trace).then(() => false, ifClosed(true))) {
              // By its name, and to the definition in the record.
              await assertNotMistaken(inIt, name);
              if (fixed !== xml) await asFile(fixed, (file) => virsh(['snapshot-create', vmUuid, file, '--redefine'], trace));
              await virsh(['snapshot-revert', vmUuid, '--snapshotname', name, '--force'], trace, ALL_DAY);
              await defineXml(definitionOn(moved), trace);
            }
          } catch (err) {
            await defineXml(before, trace);
            throw err;
          }
          await tellLibvirt(vmUuid, fixed, trace);
        } catch (err) {
          throw nowOff(err);
        }
      }
    }

    // The VM is back from here on, so nothing below is a failure of that.
    await keepDevices(vmUuid, devices, trace).catch((err: unknown) => {
      if (devices.length > 0) warnings.push(`Its passed-through devices could not be given back to it: ${failureOf(err).error}`);
    });
    // From the saved definition, so its next start works. A running guest keeps its unplugged copy
    // until then, and the Network tab says so.
    for (const nic of gone) {
      await virsh(['detach-interface', vmUuid, withMemory ? 'ethernet' : nic.type, '--mac', nic.mac, '--config'], trace).catch(() => {});
    }
    await forgetCachedChain(vmUuid);

    if (gone.length > 0) {
      const which = gone.map((nic) => `${nic.mac} on ${nic.source}`).join(', ');
      warnings.push(withMemory
        ? `This snapshot has a NIC on a network that no longer exists (${which}). The guest keeps it, connected to nothing, until its next start, when it goes.`
        : `This snapshot has a NIC on a network that no longer exists (${which}), so it was left out. Add a NIC on the Network tab to connect this VM.`);
    }
    warnings.push(...await keepLost(vmUuid, lost));
    if (discs.length > 0) warnings.push(`The disc it had in its CD drive is not there any more (${discs.map((disc) => path.basename(disc)).join(', ')}), so the drive is empty.`);

    let runs = isLive((await needVm(vmUuid)).status);
    if (runs) await thawIfFrozen(vmUuid);
    else {
      try {
        await startDomain(vmUuid, trace, { holding: true });
        runs = true;
      } catch (err) {
        warnings.unshift(`The VM is back at "${name}", but it did not start. ${failureOf(err).error}`);
      }
    }
    // What it had written since is read by nothing any more. Kept until the VM is seen to run without it.
    if (runs) {
      const problem = await mergeLayers(vmUuid, await readSnapshots(vmUuid), trace, were);
      if (problem) console.warn(`[snapshots] ${vmUuid} is back at ${name}, with files left over: ${problem}`);
    }
    return { output: formatTrace(trace), ...(warnings.length > 0 ? { warning: warnings.join(' ') } : {}) };
  });
}

// ─── Making a template of one ────────────────────────────────────────────────

/** Copies a snapshot's first disk into a complete image of its own. Listed only once it is whole. */
export async function exportSnapshotAsTemplate(
  vmUuidRaw: string, name: string, opts: { filename: string; displayName: string; storageDirId?: unknown; overwrite: boolean },
): Promise<{ output: string }> {
  const vmUuid = validateVmUuid(vmUuidRaw);
  if (!storageDirService.isTemplateName(opts.filename)) throw badRequest('A template needs a name.');
  await needVm(vmUuid);
  return whileHolding(vmUuid, 'one of its snapshots is being copied', HOLD_FROM_CHANGE, async () => {
    const trace: TraceEntry[] = [];
    const taken = (await readSnapshot(vmUuid, name)).record;
    await openDisks([...(await readDefinitions(vmUuid)).saved, ...taken.disks], trace);
    const record = await asTaken(taken);
    const images = record.disks.filter(isQcow2);
    const disk = images.find((d) => d.target === 'vda') ?? images[0];
    if (!disk) throw conflict('This snapshot has no disk image in it to make a template from.');
    let source = disk.source;
    if (usesLayers(record)) await chainOf(disk);
    else {
      const { live, now, saved } = await readDefinitions(vmUuid);
      source = (await findImages(record, live ? now : saved)).find((d) => d.target === disk.target)?.file ?? source;
    }

    const dir = await storageDirService.pickDir('templates', opts.storageDirId);
    const dest = await storageService.destinationFor('templates', dir, opts.filename, opts.overwrite);
    if (opts.overwrite) await assertTemplateFree(dest, 'replaced');
    const arriving = path.join(path.dirname(dest), arrivingName());
    const snapshot = usesLayers(record) ? undefined : `snapshot.name=${name.replace(/,/g, ',,')}`;
    await assertCopiesFit([{ file: source, format: 'qcow2', snapshot, dest: arriving }]);
    await storageService.makeImage(arriving, () => qemuImg(['convert', '-U', '-f', 'qcow2', '-O', 'qcow2', ...(snapshot ? ['-l', snapshot] : []), source, arriving], { timeout: ALL_DAY, trace }));
    await storageService.settle(arriving, dest, { overwrite: opts.overwrite, stillFree: () => assertTemplateFree(dest, 'replaced'), displayName: opts.displayName });
    return { output: formatTrace(trace) };
  });
}
