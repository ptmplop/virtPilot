// A VM's disks and CD drives: showing them, adding and taking them away, growing
// them, and finding out before a start what would stop it.

import fs from 'fs/promises';
import path from 'path';
import type { VmDisk } from '../types.js';
import { type TraceEntry, formatTrace } from './traceService.js';
import { copyName, nextDiskTarget } from '../lib/diskNames.js';
import { isImage, whatItIs, type DomainDisk } from '../lib/domainDisks.js';
import { withBootOrder, withEmptyDrive } from '../lib/domainEdits.js';
import { badRequest, conflict, failureOf, ifClosed, ImageClosed, notFound, StorageAway } from '../lib/httpError.js';
import { readQcow2Header } from '../lib/qcow2.js';
import { layerTarget } from '../lib/snapshotChain.js';
import { validateDiskTarget, validateFilename, validatePositiveInt, validateVmName, validateVmUuid } from '../lib/validate.js';
import { isSeed } from './cloudInitService.js';
import { chainOf, fileExists, mayBeThere, onImage, openDisks } from './diskChain.js';
import { assertNoOtherVm } from './diskUseService.js';
import { asFile, assertMemoryNotSaved, changeDefinition, needVm, readDefinitions, readVmDisks, virsh, type Definitions } from './domain.js';
import { imagesInUse, mergeLayers, putRecordsRight } from './imageLayers.js';
import { virshBatch } from './safeExec.js';
import { namesOf, readSnapshots } from './snapshotRecords.js';
import * as storageDirService from './storageDirService.js';
import { identityOf } from './storageDirService.js';
import * as storageService from './storageService.js';
import { openOnShares } from './storageHealth.js';
import { HOLD_FROM_CHANGE, whileHolding } from './vmHold.js';
import { buildDiskXml } from './xmlBuilder.js';

const GB = 1024 ** 3;
/** The most a disk can be, in GB. */
const MAX_GB = 65_536;

// ─── Showing them ────────────────────────────────────────────────────────────

type Shown = DomainDisk & Pick<VmDisk, 'onlyIn'>;

/**
 * One row a disk, from both definitions of a running VM. One that is only in the running copy has
 * been taken away and goes at the next stop, and one that is only saved comes at the next start.
 * The boot order is the saved one: "boot once" gives a run an order of its own.
 */
export function mergeDiskDefinitions({ live, now, saved }: Definitions): Shown[] {
  if (!live) return saved;
  const savedAs = new Map(saved.map((disk) => [disk.target, disk]));
  return [
    ...now.map((disk): Shown => {
      const later = savedAs.get(disk.target);
      return later ? { ...disk, bootOrder: later.bootOrder } : { ...disk, bootOrder: undefined, onlyIn: 'live' };
    }),
    ...saved.filter((disk) => !now.some((d) => d.target === disk.target)).map((disk): Shown => ({ ...disk, onlyIn: 'saved' })),
  ];
}

/** The files a disk is read through, its own first, or what is wrong with them, for the page that shows it. */
async function lookAt(disk: DomainDisk): Promise<{ chain: string[]; problem?: string; fileMissing?: boolean }> {
  if (disk.sourceType !== 'file' || !disk.source) return { chain: [] };
  try {
    const at = await storageDirService.holding(disk.source);
    const unreadable = at && await storageDirService.whyUnreadable(at.dir, at.purpose);
    if (unreadable) return { chain: [], problem: unreadable };
    if (!at) await storageDirService.assertFileReady(disk.source);
    if (await mayBeThere(disk.source)) return { chain: isImage(disk) ? await chainOf(disk) : [disk.source], fileMissing: false };
    return { chain: [], fileMissing: true, problem: `The file ${disk.source} is missing. ${disk.optional ? 'The VM starts without it' : `The VM can't start until it is back${disk.device === 'cdrom' ? ', or ejected' : ''}`}.` };
  } catch (err) {
    return { chain: [], ...(err instanceof ImageClosed ? {} : { problem: failureOf(err).error }) };
  }
}

/**
 * How big a disk is to the guest, read from the image itself. Not from libvirt, which opens the
 * file to answer: on a share that has stopped answering, that is one VM nobody can reach any more.
 */
async function sizeInBytes(disk: DomainDisk): Promise<number | undefined> {
  try {
    if (disk.sourceType === 'volume') {
      // Of a VM that is off libvirt can't say it by the disk (measured on 10.0), only by the volume.
      const [pool, volume] = disk.source.split('/');
      return Number((await virsh(['vol-info', '--bytes', '--pool', pool, '--vol', volume])).match(/Capacity:\s+(\d+)/)?.[1]) || undefined;
    }
    if (!disk.source.startsWith('/') || disk.sourceType !== 'file') return undefined;
    const header = disk.format === 'qcow2' ? await readQcow2Header(disk.source) : null;
    return header?.virtualSizeBytes ?? (await fs.stat(disk.source)).size;
  } catch {
    return undefined; // qemu's own, or gone
  }
}

/** A VM's disks and drives as its page shows them, with whatever is wrong with each. Throws if libvirt can't say. */
export async function getVmDisks(nameOrId: string): Promise<VmDisk[]> {
  const name = validateVmName(nameOrId);
  const rows = mergeDiskDefinitions(await readDefinitions(name));
  const uuid = /^[0-9a-f-]{36}$/i.test(name) ? name.toLowerCase() : (await needVm(name)).id;
  const recorded = new Map((await storageDirService.listDiskLocationsForVm(uuid)).map((loc) => [loc.diskFilename, loc.storageDirId]));
  const dirs = new Map((await storageDirService.listDirs()).map((dir) => [dir.id, dir]));

  const disks = await Promise.all(rows.map(async (row): Promise<VmDisk> => {
    const { chain, ...wrong } = await lookAt(row);
    // With snapshots the VM writes to a layer, and the file on record is further down.
    const file = [row.source, ...(layerTarget(row.source, uuid) ? chain : [])].map((f) => path.basename(f)).find((name) => recorded.has(name));
    const dir = dirs.get(recorded.get(file ?? '') ?? '');
    const bytes = wrong.problem ? undefined : await sizeInBytes(row);
    return {
      target: row.target,
      source: row.source,
      type: row.device,
      bus: row.bus,
      ...(row.bootOrder ? { bootOrder: row.bootOrder } : {}),
      ...(row.onlyIn ? { onlyIn: row.onlyIn } : {}),
      ...wrong,
      ...(bytes === undefined ? {} : { sizeGb: Math.round((bytes / GB) * 10) / 10 }),
      ...(file && dir ? { file, storageDirId: dir.id, storageDirName: dir.name } : {}),
    };
  }));

  // A block device, or an image only qemu may open.
  const unknown = disks.filter((disk) => disk.sizeGb === undefined && disk.source && !disk.problem);
  const answers = await virshBatch(unknown.map((disk) => ['domblkinfo', name, disk.target])).catch(() => [] as Array<string | null>);
  for (const [i, disk] of unknown.entries()) {
    const capacity = answers[i]?.match(/Capacity:\s+(\d+)/)?.[1];
    if (capacity) disk.sizeGb = Math.round((Number(capacity) / GB) * 10) / 10;
  }
  return disks;
}

const listed = (names: readonly string[]): string => names.join(names.length === 2 ? ' and ' : ', ');

/**
 * Why QEMU paused a VM, in words. It does so by itself when a disk of the host's is full, as the
 * guest would take the failed write for a broken disk. Undefined if it was somebody else's doing.
 */
export function pauseInWords(state: string | null, diskErrors: string | null, files: ReadonlyMap<string, string>): string | undefined {
  if (!/\bI\/O error\b/i.test(state ?? '')) return undefined;
  const full = [...(diskErrors ?? '').matchAll(/^(\S+): no space\s*$/gm)].map(([, target]) => files.get(target) ?? target);
  return full.length > 0
    ? `QEMU paused it, as there is no space left on the disk that holds ${listed(full)}. Make room there, then resume it.`
    : "QEMU paused it, as it could not write to one of its disks. Check the storage they are on, then resume it.";
}

export async function whyPaused(nameOrId: string): Promise<string | undefined> {
  const name = validateVmName(nameOrId);
  const [state, errors] = await virshBatch([['domstate', name, '--reason'], ['domblkerror', name]]);
  return pauseInWords(state, errors, new Map((await readVmDisks(name)).map((disk) => [disk.target, disk.source])));
}

/**
 * Which of a VM's disks a copy of it can have. `rest` is everything else it has now, by target, and
 * `notes` says in words which disks that leaves out of `what`. The copy is defined from what the VM
 * starts with next, so a disk only in one of a running VM's definitions is not for it.
 */
export function planCopy({ live, now, saved, others }: Definitions, what: string): { images: DomainDisk[]; rest: string[]; notes: string[]; none: string } {
  const attached = live ? now : saved;
  const stays = (disk: DomainDisk) => saved.some((d) => d.target === disk.target && d.source === disk.source);
  const images = attached.filter((disk) => isImage(disk) && stays(disk));
  const rest = [...attached.filter((disk) => !images.includes(disk)).map((disk) => disk.target), ...others];

  const isAre = (targets: readonly string[]) => (targets.length === 1 ? 'is' : 'are');
  const noImage = [...attached.filter((disk) => disk.device === 'disk' && !isImage(disk)).map(whatItIs), ...others];
  const only = 'VirtPilot copies only disks that a VM has as image files';
  const pending = [...attached.filter((disk) => isImage(disk) && !stays(disk)), ...(live ? saved.filter((disk) => isImage(disk) && !now.some((d) => d.target === disk.target)) : [])].map((disk) => disk.target);
  return {
    images,
    rest,
    notes: [
      ...(noImage.length > 0 ? [`${listed(noImage)} ${isAre(noImage)} not in ${what}: ${only}.`] : []),
      ...(pending.length > 0 ? [`${listed(pending)} ${isAre(pending)} not in ${what}, as ${pending.length === 1 ? 'it is' : 'they are'} only attached or detached when the VM next starts.`] : []),
    ],
    none: `${only}, and this one has ${noImage.length > 0 ? listed(noImage) : 'none'}.`,
  };
}

/** The discs in these drives that are not there any more. A VM doesn't start with one. */
export async function missingDiscs(disks: readonly DomainDisk[]): Promise<string[]> {
  const missing: string[] = [];
  for (const disc of disks.filter((d) => d.device === 'cdrom' && d.source.startsWith('/'))) {
    await storageDirService.assertFileReady(disc.source);
    if (!await mayBeThere(disc.source)) missing.push(disc.source);
  }
  return missing;
}

/**
 * The name each disk's copy goes by in a backup or a clone: that of its own file, not of a layer that
 * a snapshot has the VM writing to. A restore finds the disk by it, and by then the layer may be gone.
 * Refuses if one can't be read, as nor can it be copied. `evenIfClosed` is for when it isn't to be.
 */
export async function copyNames(vmUuid: string, disks: readonly DomainDisk[], opts: { evenIfClosed?: boolean } = {}): Promise<string[]> {
  const recorded = new Set((await storageDirService.listDiskLocationsForVm(vmUuid)).map((loc) => loc.diskFilename));
  const names = await Promise.all(disks.map(async (disk) => {
    if (recorded.has(path.basename(disk.source))) return path.basename(disk.source);
    const files = (await chainOf(disk, opts)).map((file) => path.basename(file));
    // The template at the bottom of it is on nobody's record.
    return copyName(files.find((file) => recorded.has(file)) ?? files.find((file) => !layerTarget(file, vmUuid)) ?? files[0]);
  }));
  const twice = names.find((name, i) => names.indexOf(name) !== i);
  if (twice) throw conflict(`Two of this VM's disks are both called ${twice}, and their copies could not be told apart.`);
  return names;
}

// ─── Before a start ──────────────────────────────────────────────────────────

/**
 * Refuses a start that a VM's storage would stop, and says why. libvirt finds most of this out too,
 * but in its own words, after waiting, and on a share that has gone away not at all. What VirtPilot
 * may not look at is no reason to refuse: libvirt can, and says so itself if QEMU can't.
 */
export async function assertDisksReady(nameOrId: string): Promise<void> {
  for (const disk of await readVmDisks(nameOrId, 'saved')) {
    if (disk.sourceType !== 'file' || !disk.source) continue;
    await storageDirService.assertFileReady(disk.source, { toRead: disk.device === 'cdrom' });
    if (disk.optional && !await mayBeThere(disk.source)) continue;
    if (disk.device === 'disk') await openOnShares(await chainOf(disk).catch(ifClosed([])));
    else if (await mayBeThere(disk.source)) await openOnShares([disk.source]);
    else throw conflict(`The disc in the CD drive ${disk.target} is not there any more: ${disk.source}. Eject it on the Disks tab and start the VM again.`);
  }
}

// ─── Adding, attaching, detaching ────────────────────────────────────────────

const targetsOf = ({ now, saved }: Definitions): string[] => [...now, ...saved].map((disk) => disk.target);

/** Attaches an image, to the running guest too if there is one. */
async function attach(vmUuid: string, file: string, target: string, trace: TraceEntry[]): Promise<void> {
  await asFile(buildDiskXml({ file, target }), (xml) => virsh(['attach-device', vmUuid, xml, '--persistent'], trace, 60_000));
}

/** `takenNames` are the names its backups keep disks under, or null if they can't be read. */
export async function addDisk(vmUuidRaw: string, opts: { sizeGb: number; target?: string; storageDirId?: string; takenNames: readonly string[] | null }): Promise<{ output: string; diskPath: string; target: string }> {
  const vmUuid = validateVmUuid(vmUuidRaw);
  if (opts.target !== undefined && !/^vd[a-z]{1,2}$/.test(opts.target)) throw badRequest('target must be a name such as vdb.');
  return whileHolding(vmUuid, 'a disk is being added to it', HOLD_FROM_CHANGE, async () => {
    const definitions = await readDefinitions(vmUuid);
    const taken = targetsOf(definitions);
    const target = opts.target ?? nextDiskTarget(taken);
    if (taken.includes(target)) throw conflict(`This VM already has a disk ${target}.`);

    const trace: TraceEntry[] = [];
    const names = [...definitions.now, ...definitions.saved].map((disk) => path.basename(disk.source));
    const { diskPath, filename } = await storageService.createBlankDisk(vmUuid, opts.sizeGb, opts.storageDirId, opts.takenNames && [...opts.takenNames, ...names], trace);
    try {
      await attach(vmUuid, diskPath, target, trace);
    } catch (err) {
      // It can have been attached all the same, by a command that was only given up on. Then it stays.
      const after = await readDefinitions(vmUuid).catch(() => null);
      if (after && ![...after.now, ...after.saved].some((disk) => disk.source === diskPath)) {
        await fs.unlink(diskPath).catch(() => {});
        await storageDirService.deleteDiskLocation(vmUuid, filename);
      }
      throw err;
    }
    return { output: formatTrace(trace), diskPath, target };
  });
}

/** Where one of a VM's disk files is, whether or not the VM has it attached. */
export async function findDiskFile(vmUuid: string, filenameRaw: string): Promise<{ filename: string; file: string; dir: storageDirService.StorageDir }> {
  const filename = validateFilename(filenameRaw);
  const loc = (await storageDirService.listDiskLocationsForVm(vmUuid)).find((l) => l.diskFilename === filename);
  const dir = loc && await storageDirService.getDir(loc.storageDirId);
  if (!dir) throw notFound(`There is no disk file called ${filename} for this VM.`);
  return { filename, file: path.join(storageDirService.getVmDisksSubdir(dir), vmUuid, filename), dir };
}

async function assertNotInUse(vmUuid: string, file: string, filename: string): Promise<void> {
  const it = await identityOf(file);
  for (const [image, using] of await imagesInUse(vmUuid)) {
    if (await identityOf(image) === it) throw conflict(`${filename} is in use: ${using} is read through it.`);
  }
}

/** Gives a VM one of its own disk files back: one that was detached and kept. */
export async function attachDiskFile(vmUuidRaw: string, filenameRaw: string): Promise<{ output: string; target: string }> {
  const vmUuid = validateVmUuid(vmUuidRaw);
  return whileHolding(vmUuid, 'a disk is being attached to it', HOLD_FROM_CHANGE, async () => {
    const { filename, file, dir } = await findDiskFile(vmUuid, filenameRaw);
    await storageDirService.assertReady(dir, 'vmDisks');
    if (!await fileExists(file)) throw notFound(`The file ${file} is missing.`);
    // With the template it was made from, or the VM would not start again.
    await chainOf({ source: file, format: 'qcow2' });
    await assertNotInUse(vmUuid, file, filename);
    await assertNoOtherVm(vmUuid, [file], 'attached');
    const target = nextDiskTarget(targetsOf(await readDefinitions(vmUuid)));
    const trace: TraceEntry[] = [];
    await attach(vmUuid, file, target, trace);
    // On record it was a file of its own. Now it is a layer of the disk that is under it, as any other.
    if (layerTarget(file, vmUuid)) await storageDirService.deleteDiskLocation(vmUuid, filename);
    return { output: formatTrace(trace), target };
  });
}

/**
 * Deletes a disk file its VM doesn't use any more. `forget` also drops the record of one whose
 * storage can't be reached, for a volume that is never coming back.
 */
export async function deleteDiskFile(vmUuidRaw: string, filenameRaw: string, opts: { forget?: boolean } = {}): Promise<void> {
  const vmUuid = validateVmUuid(vmUuidRaw);
  await whileHolding(vmUuid, 'one of its disk files is being deleted', HOLD_FROM_CHANGE, async () => {
    const { filename, file, dir } = await findDiskFile(vmUuid, filenameRaw);
    const definitions = await readDefinitions(vmUuid);
    const it = await identityOf(file);
    for (const disk of [...definitions.now, ...definitions.saved].filter(isImage)) {
      if (disk.source === file || await identityOf(disk.source) === it) throw conflict(`${filename} is this VM's disk ${disk.target}. Detach it first.`);
    }
    if (!definitions.live) assertMemoryNotSaved(definitions);
    try {
      await storageDirService.assertReady(dir, 'vmDisks');
      await assertNotInUse(vmUuid, file, filename);
      await assertNoOtherVm(vmUuid, [file], 'deleted');
      if (layerTarget(file, vmUuid)) await putRecordsRight(vmUuid, await readSnapshots(vmUuid), []);
      await fs.rm(file, { force: true });
    } catch (err) {
      if (!opts.forget || !(err instanceof StorageAway)) throw err;
    }
    await storageDirService.deleteDiskLocation(vmUuid, filename);
  });
}

/**
 * Takes a disk away from a VM and keeps its file. A running guest is asked to let go of it, and
 * libvirt says it went well after five seconds of silence too: `pending` says it has not gone yet.
 */
export async function detachDisk(vmUuidRaw: string, targetRaw: string): Promise<{ output: string; pending: boolean; file: string }> {
  const vmUuid = validateVmUuid(vmUuidRaw);
  const target = validateDiskTarget(targetRaw);
  return whileHolding(vmUuid, 'one of its disks is being detached', HOLD_FROM_CHANGE, async () => {
    const trace: TraceEntry[] = [];
    let definitions = await readDefinitions(vmUuid);
    const find = ({ live, now, saved }: Definitions) => (live ? now.find((disk) => disk.target === target) : undefined) ?? saved.find((disk) => disk.target === target);
    let disk = find(definitions);
    if (!disk) throw notFound(`This VM has no disk ${target}.`);
    if (disk.device === 'cdrom') throw badRequest(`${target} is a CD drive, which stays. Eject the disc in it instead.`);

    if (isImage(disk)) {
      const snapshots = await readSnapshots(vmUuid);
      const partOf = snapshots.filter((snap) => snap.layers.some((layer) => layer.target === target));
      if (partOf.length > 0) {
        throw conflict(`${target} is part of ${partOf.length === 1 ? 'the snapshot' : 'the snapshots'} ${namesOf(partOf)}, which could not be restored without it. Delete ${partOf.length === 1 ? 'it' : 'them'} first.`);
      }
      // What the VM wrote last can still be in a layer of its own. It has to be in the file that is kept.
      const recorded = (await storageDirService.listDiskLocationsForVm(vmUuid)).some((loc) => loc.diskFilename === path.basename(disk!.source));
      if (!recorded && layerTarget(disk.source, vmUuid)) {
        const problem = await mergeLayers(vmUuid, snapshots, trace);
        if (problem) throw conflict(`What this VM last wrote to ${target} is still in a layer of its own, which could not be merged. ${problem}`);
        definitions = await readDefinitions(vmUuid);
        disk = find(definitions) ?? disk;
      }
    }

    const inNow = definitions.live && definitions.now.some((d) => d.target === target);
    const inSaved = definitions.saved.some((d) => d.target === target);
    await virsh(['detach-disk', vmUuid, target, inNow && inSaved ? '--persistent' : inNow ? '--live' : '--config'], trace);
    const pending = inNow && await readVmDisks(vmUuid).then((left) => left.some((d) => d.target === target), () => true);
    return { output: formatTrace(trace), pending, file: disk.source };
  });
}

// ─── CD drives ───────────────────────────────────────────────────────────────

/** The drive a disc goes into when none is named. VirtPilot's own VMs have `sdb` for that, and another tool's what they were made with. */
export function driveForDisc(disks: readonly DomainDisk[]): string | undefined {
  const drives = disks.filter((disk) => disk.device === 'cdrom' && !isSeed(disk.source));
  return (drives.find((drive) => drive.target === 'sdb') ?? drives.find((drive) => !drive.source) ?? drives[0])?.target;
}

/** A CD drive, as the VM has it while it runs and as it is saved. */
async function findDrive(name: string, targetRaw?: string): Promise<{ target: string; now?: DomainDisk; saved?: DomainDisk }> {
  const named = targetRaw === undefined ? undefined : validateDiskTarget(targetRaw);
  const definitions = await readDefinitions(name);
  const target = named ?? driveForDisc(mergeDiskDefinitions(definitions));
  if (!target) throw conflict('This VM has no CD drive to put a disc in. Give it one first, with virt-manager or virsh edit.');
  const drive = (disks: readonly DomainDisk[]) => disks.find((d) => d.target === target && d.device === 'cdrom');
  const found = { target, now: definitions.live ? drive(definitions.now) : undefined, saved: drive(definitions.saved) };
  if (!found.now && !found.saved) throw notFound(`This VM has no CD drive ${target}.`);
  return found;
}

/** The flags for what is done to both definitions, for each call it takes: libvirt refuses it in one for a drive that is on another bus in each. */
export function callsFor(now?: DomainDisk, saved?: DomainDisk): string[][] {
  const flags = [...(now ? ['--live'] : []), ...(saved ? ['--config'] : [])];
  return now && saved && now.bus !== saved.bus ? flags.map((flag) => [flag]) : flags.length > 0 ? [flags] : [];
}

export async function insertDisc(nameOrId: string, isoPath: string, targetDev?: string): Promise<string> {
  const name = validateVmName(nameOrId);
  const { target, now, saved } = await findDrive(name, targetDev);
  const trace: TraceEntry[] = [];
  for (const flags of callsFor(now, saved)) {
    await virsh(['change-media', name, target, isoPath, ...flags], trace).catch((err: unknown) => {
      throw /is not removable/.test(failureOf(err).error) ? conflict(`The CD drive ${target} is on USB, so its disc can only be changed while the VM is off. Shut it down first.`) : err;
    });
  }
  return formatTrace(trace);
}

export async function ejectDisc(nameOrId: string, targetDev: string): Promise<string> {
  const name = validateVmName(nameOrId);
  const { target, now, saved } = await findDrive(name, targetDev);
  if (!now?.source && !saved?.source) throw conflict('There is no disc in that drive.');
  const trace: TraceEntry[] = [];
  // QEMU doesn't let go of a disc on USB alone, nor start with a drive that is empty there. So the drive goes
  // from a running VM, and is back at its next start, empty and on SATA.
  const onUsb = (drive?: DomainDisk) => !!drive?.source && drive.bus === 'usb';
  const elsewhere = (drive?: DomainDisk) => (drive?.source && drive.bus !== 'usb' ? drive : undefined);
  if (onUsb(now)) await virsh(['detach-disk', name, target, '--live'], trace);
  for (const flags of callsFor(elsewhere(now), elsewhere(saved))) await virsh(['change-media', name, target, '--eject', ...flags], trace);
  if (onUsb(saved)) await changeDefinition(name, (xml) => withEmptyDrive(xml, target), trace);
  return formatTrace(trace);
}

// ─── Growing ─────────────────────────────────────────────────────────────────

export async function resizeDisk(vmUuidRaw: string, targetRaw: string, addGbRaw: unknown): Promise<string> {
  const vmUuid = validateVmUuid(vmUuidRaw);
  const target = validateDiskTarget(targetRaw);
  const addGb = validatePositiveInt(addGbRaw, MAX_GB, 'size to add');
  return whileHolding(vmUuid, 'one of its disks is being grown', HOLD_FROM_CHANGE, async () => {
    const { live, now, saved, memorySaved } = await readDefinitions(vmUuid);
    const running = live ? now.find((d) => d.target === target) : undefined;
    const disk = running ?? saved.find((d) => d.target === target);
    if (!disk) throw notFound(`This VM has no disk ${target}.`);
    if (!isImage(disk)) throw badRequest(disk.device === 'cdrom' ? `${target} is a CD drive, not a disk.` : `${whatItIs(disk)} can't be grown here, as VirtPilot grows only image files.`);
    if (!live) assertMemoryNotSaved({ memorySaved });
    await storageDirService.assertFileReady(disk.source, { toRead: false });

    const trace: TraceEntry[] = [];
    if (!running) await openDisks([disk], trace);
    // As qemu's user, as it may be the only one allowed to open a running VM's image.
    const info = JSON.parse(await onImage(disk.source, ['info', '-U', '-f', disk.format, '--output=json', disk.source], { timeout: 60_000 })) as { 'virtual-size': number };
    const bytes = info['virtual-size'] + addGb * GB;
    if (bytes > MAX_GB * GB) throw badRequest(`A disk can be at most ${MAX_GB} GB.`);
    // What was being merged when VirtPilot was last stopped is at it until somebody ends that (`fold`), and QEMU doesn't grow a disk meanwhile.
    if (running?.merging && layerTarget(running.source, vmUuid)) await virsh(['blockjob', vmUuid, target, '--abort'], trace, 120_000);
    if (running) await virsh(['blockresize', vmUuid, target, `${bytes}b`], trace, 120_000);
    else await onImage(disk.source, ['resize', '-f', disk.format, disk.source, String(bytes)], { timeout: 120_000, trace });
    return formatTrace(trace);
  });
}

// ─── Boot order ──────────────────────────────────────────────────────────────

export async function getBootOrder(nameOrId: string): Promise<string[]> {
  return (await readVmDisks(nameOrId, 'saved')).filter((disk) => disk.bootOrder).sort((a, b) => a.bootOrder! - b.bootOrder!).map((disk) => disk.target);
}

/** From the VM's next start. An empty list leaves it to libvirt, which starts from the first disk. */
export async function setBootOrder(nameOrId: string, orderRaw: unknown): Promise<string> {
  const name = validateVmName(nameOrId);
  if (!Array.isArray(orderRaw)) throw badRequest('bootOrder must be a list of disks, such as ["sdb", "vda"].');
  const order = orderRaw.map(validateDiskTarget);
  if (new Set(order).size < order.length) throw badRequest('bootOrder has a disk in it twice.');
  const has = (await readVmDisks(name, 'saved')).map((disk) => disk.target);
  const unknown = order.filter((target) => !has.includes(target));
  if (unknown.length > 0) throw badRequest(`This VM has no disk ${unknown.join(', ')}. It has ${has.join(', ')}.`);
  const trace: TraceEntry[] = [];
  await changeDefinition(name, (xml) => withBootOrder(xml, order), trace);
  return formatTrace(trace);
}
