// VMs' disks as the files they are: the list of all of them for the Storage page,
// moving one to another folder, downloading one, and deleting those a VM left
// behind when it was deleted.

import fs from 'fs/promises';
import path from 'path';
import { randomUUID } from 'crypto';
import { isImage, type DomainDisk } from '../lib/domainDisks.js';
import { withDiskSource } from '../lib/domainEdits.js';
import { badRequest, conflict, failureOf, HttpError, ifClosed, notFound } from '../lib/httpError.js';
import { arrivingName } from '../lib/moveFile.js';
import { layerTarget } from '../lib/snapshotChain.js';
import { listed } from '../lib/templateUse.js';
import { validateVmUuid } from '../lib/validate.js';
import { deleteCloudInitArtifacts } from './cloudInitService.js';
import { assertCopiesFit } from './copyRoom.js';
import { chainOf, fileExists, mayBeThere } from './diskChain.js';
import { assertNoOtherVm, listVmFiles, vmsByFile, type VmFiles } from './diskUseService.js';
import { ALL_DAY, assertMemoryNotSaved, byPath, changeDefinition, findVm, isLive, listDomains, readDefinitions, readVmDisks, virsh, volumeArgs } from './domain.js';
import { builtOn, mergeEverything, partsOf } from './imageLayers.js';
import { qemuImg } from './safeExec.js';
import { namesOf, readSnapshots } from './snapshotRecords.js';
import * as storageDirService from './storageDirService.js';
import { identityOf } from './storageDirService.js';
import * as storageService from './storageService.js';
import type { TraceEntry } from './traceService.js';
import { findDiskFile } from './vmDisks.js';
import { HOLD_DISKS, HOLD_EVERYTHING, holdVm, mustWait, whileHolding } from './vmHold.js';
import { deleteVmMeta, getVmMeta, listVmMetas } from './vmMetaService.js';

// ─── All of them ─────────────────────────────────────────────────────────────

export interface ListedDisk {
  vmUuid: string;
  vmName: string;
  filename: string;
  /** What the file takes up. Null while its storage can't be read. */
  sizeGb: number | null;
  vmExists: boolean;
  vmStatus: string | null;
  storageDirId: string;
  storageDirName: string;
  /** The disk it is of its VM, or null for one the VM has let go of, or was deleted without. */
  target: string | null;
  attached: boolean;
  /** Other VMs that have a disk on one its own VM has let go of, or was deleted without: made by hand from it. */
  usedBy?: string[];
  /** Why it can't be used right now, in words. */
  problem?: string;
}

/** Whose disks a folder holds, for a person: libvirt's name for the VM, or the last one it had. */
async function nameOfVm(vmUuid: string): Promise<string> {
  const marked = (await fs.readFile(path.join(storageService.getSystemVmDir(vmUuid), 'name.txt'), 'utf8').catch(() => '')).trim();
  return marked || (await getVmMeta(vmUuid).catch(() => null))?.name || vmUuid;
}

/** Which disk of a VM each of its files is, or is under. What can't be made out counts as in use. */
async function targetsByFile(vm: VmFiles, files: readonly string[]): Promise<Map<string, string>> {
  const targets = new Map<string, string>();
  const identities = new Map(await Promise.all(files.map(async (file) => [file, await identityOf(file)] as const)));
  const found = (target: string, are: (identity: string) => boolean) => {
    for (const [file, identity] of identities) if (!targets.has(file) && are(identity)) targets.set(file, target);
  };
  for (const disk of vm.images) {
    const it = await identityOf(disk.source);
    found(disk.target, (identity) => identity === it);
  }
  // With snapshots a disk is written to in a layer, and the file on record is further down.
  for (const disk of targets.size < files.length ? vm.images : []) {
    // One that is closed to VirtPilot was made elsewhere, and is on none of these. Deleting one looks more closely.
    const chain = await chainOf(disk).catch(ifClosed([disk.source])).then((all) => Promise.all(all.map(identityOf)), () => null);
    found(disk.target, (identity) => !chain || chain.includes(identity));
  }
  return targets;
}

/** Every disk file on record. Throws if libvirt can't say which belong to a VM, as the rest have a delete button. */
export async function listDiskFiles(): Promise<ListedDisk[]> {
  let vms: VmFiles[];
  let status: Map<string, string>;
  try {
    status = new Map((await listDomains()).map((vm) => [vm.id, vm.status]));
    vms = await listVmFiles();
  } catch (err) {
    throw new HttpError(503, `libvirt is not answering, so there is no telling which disks belong to a VM (${failureOf(err).error})`, err);
  }
  const locations = await storageDirService.listAllDiskLocations();
  const dirs = new Map((await storageDirService.listDirs()).map((dir) => [dir.id, dir]));
  const away = new Map(await Promise.all([...dirs.values()].map(async (dir) => [dir.id, await storageDirService.whyUnreadable(dir, 'vmDisks')] as const)));

  let others: Promise<Map<string, string[]>> | undefined;
  const byVm = new Map<string, typeof locations>();
  for (const loc of locations) byVm.set(loc.vmUuid, [...(byVm.get(loc.vmUuid) ?? []), loc]);
  const rows = await Promise.all([...byVm].map(async ([vmUuid, mine]): Promise<ListedDisk[]> => {
    const vm = vms.find((v) => v.id === vmUuid);
    const vmName = vm?.name ?? await nameOfVm(vmUuid);
    const files = mine.flatMap((loc) => {
      const dir = dirs.get(loc.storageDirId);
      return dir ? [{ dir, filename: loc.diskFilename, file: path.join(storageDirService.getVmDisksSubdir(dir), vmUuid, loc.diskFilename) }] : [];
    });
    const targets = vm ? await targetsByFile(vm, files.map(({ file }) => file)) : new Map<string, string>();
    return Promise.all(files.map(async ({ dir, filename, file }): Promise<ListedDisk> => {
      const unreadable = away.get(dir.id);
      const stat = unreadable ? null : await fs.stat(file).catch(() => null);
      const problem = unreadable ?? (stat ? undefined : `The file ${file} is missing.`);
      const usedBy = targets.has(file) || !stat ? undefined : (await (others ??= vmsByFile(vms))).get(await identityOf(file));
      return {
        vmUuid,
        vmName,
        filename,
        sizeGb: stat ? Math.round((stat.size / 1024 ** 3) * 100) / 100 : null,
        vmExists: !!vm,
        vmStatus: status.get(vmUuid) ?? null,
        storageDirId: dir.id,
        storageDirName: dir.name,
        target: targets.get(file) ?? null,
        attached: targets.has(file),
        ...(usedBy ? { usedBy } : {}),
        ...(problem ? { problem } : {}),
      };
    }));
  }));
  return rows.flat();
}

// ─── What a deleted VM left ──────────────────────────────────────────────────

/**
 * Refuses to delete what a VM has in its folders while another VM has its own disk on one: made by hand
 * from a disk that was kept, or shared between the two on purpose.
 */
export async function assertDisksFree(vmUuid: string): Promise<void> {
  const own = (await storageService.vmFolders(vmUuid)).flatMap(({ folder, files }) => files.map((name) => path.join(folder, name)));
  await assertNoOtherVm(vmUuid, own, 'deleted');
}

/** A disk that isn't in its VM's own folders, as another tool made it, or somebody put it there. */
export interface DiskElsewhere {
  /** A file or a device, or what the definition calls it if it has no path. */
  image: string;
  /** What snapshots started on it, and goes with the VM: nobody else needs it. */
  layers: string[];
  /** Every file beside it that goes by the name of a layer of this VM's. What of them doesn't go has to be named. */
  beside: string[];
  /** What it is built on that nothing else here needs. */
  under: string[];
  /** The other VMs that have it. */
  usedBy: string[];
  /** What virsh calls it, if it goes with its VM: one of libvirt's storage pools has it, and nobody else does. */
  volume?: string[];
}

/** The disks a VM has outside the folders that go with it. Asked while it is there, as nothing says so afterwards. */
export async function disksElsewhere(vmUuid: string): Promise<DiskElsewhere[]> {
  const { now, saved } = await readDefinitions(vmUuid);
  const all = [...saved, ...now].filter((disk, i, both) => disk.device === 'disk' && disk.source && both.findIndex(({ source }) => source === disk.source) === i);
  const [disks] = await byPath([all]);
  // One that it has only until it stops isn't its own, and isn't deleted either.
  const passing = new Set(disks.filter((_disk, i) => !saved.includes(all[i])));
  const own = await Promise.all((await storageService.ownFolders(vmUuid)).map(identityOf));
  const folders = await Promise.all(disks.map((disk) => identityOf(path.dirname(disk.source))));
  const elsewhere = disks.filter((_disk, i) => !own.includes(folders[i]));
  if (elsewhere.length === 0) return [];

  const using = await vmsByFile((await listVmFiles()).filter((vm) => vm.id !== vmUuid));
  const usersOf = async (file: string) => using.get(await identityOf(file)) ?? [];
  const nobodyNeeds = async (files: readonly string[]) => {
    const users = await Promise.all(files.map(usersOf));
    return files.filter((_file, i) => users[i].length === 0);
  };
  const snapshots = await readSnapshots(vmUuid);
  const found = new Map<string, DiskElsewhere>();
  for (const disk of elsewhere) {
    const { image, layers, beside, under } = (path.isAbsolute(disk.source) && await partsOf(disk, vmUuid, snapshots).catch(() => null)) || { image: disk.source, layers: [], beside: [], under: [] };
    if (found.has(image)) continue;
    const usedBy = await usersOf(image);
    const unused: string[] = [];
    for (const file of await nobodyNeeds(under)) if (!await storageDirService.holding(file)) unused.push(file);
    // What is in VirtPilot's own folders is a template, an ISO or another VM's, whatever libvirt makes of that folder.
    const stays = usedBy.length > 0 || passing.has(disk) || await storageDirService.holding(image);
    // What was written to a disk that isn't its own since a snapshot of this VM is as little its own.
    found.set(image, { image, layers: passing.has(disk) ? [] : await nobodyNeeds(layers), beside, under: unused, usedBy, volume: stays ? undefined : await volumeOf(disk, image) });
  }
  return [...found.values()];
}

/** What virsh calls a disk that one of libvirt's storage pools has. Where libvirt can't say, it is asked to delete it, and says why it can't. */
async function volumeOf(disk: DomainDisk, image: string): Promise<string[] | undefined> {
  if (disk.sourceType === 'volume') return volumeArgs(image);
  // Of what is on a server, pools only have Ceph's images by the name a VM has.
  if (disk.sourceType === 'network' && !image.startsWith('rbd:')) return undefined;
  const volume = [image.replace(/^rbd:/, '')];
  return virsh(['vol-path', ...volume]).then(() => volume, (err: unknown) => (/Storage volume not found/i.test(String((err as { stderr?: unknown }).stderr)) ? undefined : volume));
}

/**
 * Deletes what goes with a VM that has just gone of the disks it had elsewhere: what its snapshots started, and what
 * libvirt has in a storage pool. Returns in words what should have gone and didn't, and what was left on purpose.
 */
export async function deleteElsewhere(disks: readonly DiskElsewhere[], trace: TraceEntry[]): Promise<{ failed: string[]; left: string[] }> {
  const failed: string[] = [];
  const left: string[] = [];
  const names: string[] = [];
  for (const { image, layers, under, usedBy, volume } of disks) {
    try {
      if (path.isAbsolute(image)) await storageDirService.assertFileReady(image);
      for (const file of layers) {
        await fs.rm(file, { force: true });
        trace.push({ cmd: `rm ${file}`, stdout: '', stderr: '', exitCode: 0 });
      }
      if (path.isAbsolute(image) && !await mayBeThere(image)) failed.push(`${image} is not there right now.`);
      else if (usedBy.length > 0) left.push(`Its disk ${image} is still there, as ${listed(usedBy)} ${usedBy.length === 1 ? 'needs' : 'need'} it.`);
      else if (!volume) names.push(layers.length > 0 ? `${image} (as it was before its first snapshot)` : image, ...under);
      else {
        await virsh(['vol-delete', ...volume], trace, 120_000);
        if (under.length > 0) left.push(`What its disk ${path.basename(image)} was built on is still there: ${listed(under)}.`);
      }
    } catch (err) {
      // libvirt names it in both halves of its message, and it has been named here.
      const why = failureOf(err).error.replace(`Failed to delete vol ${volume?.[0]} `, '').replace(` '${image}'`, '');
      failed.push(`${image}: ${why}${/[.!?]$/.test(why) ? '' : '.'}`);
    }
  }
  const layers: string[] = [];
  for (const file of new Set(disks.flatMap((disk) => disk.beside))) if (await fileExists(file).catch(() => false)) layers.push(file);
  const [disk, are, it] = names.length === 1 ? ['disk', 'is', 'it'] : ['disks', 'are', 'them'];
  if (names.length > 0) left.push(`Its ${disk} ${names.join(', ')} ${are} still there. VirtPilot didn't make ${it} for this VM, so delete ${it} by hand if nothing else needs ${it}.`);
  // Of a disk it had let go of, or had only until it stopped, or a copy that somebody made.
  if (layers.length > 0) left.push(`${listed(layers)} ${layers.length === 1 ? 'is' : 'are'} still there too, named like a file of its snapshots. What was written last to a disk that isn't its own any more can be in there.`);
  return { failed, left };
}

/**
 * Deletes the disks kept from a VM that was deleted. `forget` also drops what is on record about
 * those that can't be reached, for a volume that is never coming back.
 */
export async function deleteLeftDisks(vmUuidRaw: string, opts: { forget?: boolean } = {}): Promise<void> {
  const vmUuid = validateVmUuid(vmUuidRaw);
  await whileHolding(vmUuid, 'the disks it left are being deleted', HOLD_EVERYTHING, async () => {
    // Only libvirt saying that it has no such VM will do. Not answering is not that.
    const vm = await findVm(vmUuid).catch((err: unknown) => {
      throw new HttpError(503, `libvirt is not answering, so these disks may belong to a VM and were left alone (${failureOf(err).error})`, err);
    });
    if (vm) throw conflict(`These disks belong to ${vm.name}. Delete the VM first.`);
    if (!opts.forget) await storageService.assertVmDisksReachable(vmUuid);
    await assertDisksFree(vmUuid);
    const { left } = await storageService.deleteVmDir(vmUuid, opts);
    // The record has the guest's password, and stays only while there is a disk that somebody may define it again with.
    if (opts.forget || (await storageDirService.listDiskLocationsForVm(vmUuid)).length === 0) {
      await deleteCloudInitArtifacts(vmUuid);
      await deleteVmMeta(vmUuid);
    }
    if (left.length > 0 && !opts.forget) throw conflict(`Some of its files could not be deleted. ${left.join(' ')}`);
  });
}

/**
 * Called once libvirt answers. The record of a VM that another tool deleted, with the guest's password in it, goes
 * with the disks it left, above, and stays as long as there is anything of it here, as somebody may define it
 * again. Versions before 2.18.4 left it for good.
 */
export async function dropRecordsOfMissingVms(): Promise<void> {
  const withDisks = new Set((await storageDirService.listAllDiskLocations()).map((loc) => loc.vmUuid));
  let dropped = 0;
  for (const { uuid } of await listVmMetas()) {
    if (withDisks.has(uuid) || await fileExists(storageService.getSystemVmDir(uuid)) || (await findVm(uuid).catch(() => undefined)) !== null) continue;
    await deleteVmMeta(uuid);
    dropped++;
  }
  if (dropped > 0) console.log(`[vm-meta] Dropped the records of ${dropped} VM(s) that no longer exist`);
}

// ─── Moving one ──────────────────────────────────────────────────────────────

/**
 * Moves a disk's file to another storage folder, attached or not. Its VM has to be off. A copy
 * between file systems can take hours, so the VM is held, and it is looked at again before the
 * original goes: virsh can start it whatever is held here.
 */
export async function moveDiskFile(vmUuidRaw: string, filenameRaw: string, storageDirId: unknown, trace: TraceEntry[]): Promise<{ filename: string; from: storageDirService.StorageDir; to: storageDirService.StorageDir }> {
  const vmUuid = validateVmUuid(vmUuidRaw);
  if (typeof storageDirId !== 'string' || !storageDirId) throw badRequest('storageDirId is required.');
  return whileHolding(vmUuid, 'its disk is being moved', HOLD_DISKS, async () => {
    const { filename } = await findDiskFile(vmUuid, filenameRaw);
    const vm = await findVm(vmUuid);
    if (vm && isLive(vm.status)) throw conflict('Shut the VM down first: a disk can\'t be moved while it is in use.');
    if (vm) {
      assertMemoryNotSaved(vm);
      // They name the disk by where it is, and the layers of the other kind are found from there.
      const snapshots = await readSnapshots(vmUuid);
      if (snapshots.length > 0) {
        throw conflict(`This VM has ${snapshots.length === 1 ? 'a snapshot' : 'snapshots'} that could not be restored once a disk has moved: ${namesOf(snapshots)}. Delete ${snapshots.length === 1 ? 'it' : 'them'} first.`);
      }
      if ((await readVmDisks(vmUuid, 'saved')).some((disk) => isImage(disk) && layerTarget(disk.source, vmUuid))) await mergeEverything(vmUuid, trace);
    }

    const plan = await storageService.planVmDiskMove(vmUuid, filename, storageDirId);
    const moved = { filename, from: plan.fromDir, to: plan.toDir };
    const other = await builtOn(vmUuid, plan.oldPath);
    if (other) throw conflict(`${filename} can't be moved: the disk file ${other} is built on it. Delete that one first.`);
    await assertNoOtherVm(vmUuid, [plan.oldPath], 'moved');
    // The definition can have it by another path, through a link, and that leads nowhere afterwards.
    const it = await identityOf(plan.oldPath);
    const paths = new Set([plan.oldPath]);
    for (const { source } of vm ? await readVmDisks(vmUuid, 'saved') : []) if (source && await identityOf(source) === it) paths.add(source);
    await storageService.executeVmDiskMove(plan, async () => {
      const now = await findVm(vmUuid);
      if (now && isLive(now.status)) throw conflict('The VM was started while its disk was being copied, so the copy was thrown away and the disk stays where it was.');
      await assertNoOtherVm(vmUuid, [plan.oldPath], 'moved');
    });
    if (!vm) return moved;

    try {
      // As it is now: anyone may have changed it in the hours since. A disk it has let go of is in none of it.
      const target = (await readVmDisks(vmUuid, 'saved')).find((disk) => paths.has(disk.source))?.target;
      if (target) await changeDefinition(vmUuid, (xml) => withDiskSource(xml, target, plan.newPath), trace);
    } catch (err) {
      const { status, error } = failureOf(err);
      // What failed may only have been the answer, and then the disk has to stay where the definition has it.
      const disks = await readVmDisks(vmUuid, 'saved').catch(() => null);
      if (disks?.some((disk) => disk.source === plan.newPath)) return moved;
      if (!disks) {
        throw new HttpError(status, `The disk is in "${plan.toDir.name}" now, but libvirt stopped answering before it said whether the VM knows. ${error} ` +
          'Look at its Disks tab once libvirt answers: if it says there that the file is missing, move the disk back.', err);
      }
      const undone = await storageService.rollbackVmDiskMove(plan).then(() => 'The disk was put back where it was.',
        (failed: unknown) => `The disk is at ${plan.newPath} now, and could not be put back: ${failureOf(failed).error}`);
      throw new HttpError(status, `libvirt did not take the disk's new place. ${error} ${undone}`, err);
    }
    return moved;
  });
}

// ─── Downloading one ─────────────────────────────────────────────────────────

export interface DiskDownload {
  file: string;
  sizeBytes: number;
  /** What the browser saves it as. */
  name: string;
  vmName: string;
  /** Once, when the last byte has gone or the browser has. */
  done: () => Promise<void>;
}

/** How long a disk that was made ready waits for the browser to come for it. */
const UNCLAIMED_MS = 2 * 60_000;
const ready = new Map<string, { download: DiskDownload; unclaimed: NodeJS.Timeout }>();

/** The image a file's disk is read from now: itself, or the layer its VM writes to on top of it. */
async function currentImage(vmUuid: string, file: string): Promise<string> {
  if (!await findVm(vmUuid)) return file;
  const it = await identityOf(file);
  for (const disk of (await readDefinitions(vmUuid)).saved.filter(isImage)) {
    for (const one of layerTarget(disk.source, vmUuid) ? await chainOf(disk) : [disk.source]) if (await identityOf(one) === it) return disk.source;
  }
  return file;
}

/**
 * Gets a disk ready to download, and returns what it can be claimed with. A disk made from a
 * template is only what has changed since, and is no use without it, so what is downloaded is a
 * whole copy in that case, made here first. One that is whole already is sent as it is, with its VM
 * kept off meanwhile.
 */
export async function prepareDiskDownload(vmUuidRaw: string, filenameRaw: string): Promise<string> {
  const vmUuid = validateVmUuid(vmUuidRaw);
  const release = holdVm(vmUuid, 'its disk is being downloaded', HOLD_DISKS);
  if (!release) throw mustWait(vmUuid);
  let kept = false;
  try {
    const { filename, file, dir } = await findDiskFile(vmUuid, filenameRaw);
    if (!filename.endsWith('.qcow2')) throw badRequest('Only qcow2 disk files can be downloaded.');
    const vm = await findVm(vmUuid);
    if (vm && isLive(vm.status)) throw conflict('Shut the VM down first: a disk that is being written to can\'t be downloaded whole.');
    await storageDirService.assertReady(dir, 'vmDisks', { toRead: true });
    if (!await fileExists(file)) throw notFound(`The file ${file} is missing.`);
    // Which may be running, and writing to it.
    await assertNoOtherVm(vmUuid, [file], 'downloaded');

    const image = await currentImage(vmUuid, file);
    const whole = (await chainOf({ source: image, format: 'qcow2' })).length === 1;
    const vmName = vm?.name ?? await nameOfVm(vmUuid);
    const about = { vmName, name: `${vmName}-${filename}`.replace(/[^A-Za-z0-9._-]/g, '_') };
    let download: DiskDownload;
    if (whole) {
      download = { ...about, file, sizeBytes: (await fs.stat(file)).size, done: async () => release() };
      kept = true;
    } else {
      await storageDirService.assertReady(dir, 'vmDisks');
      const copy = path.join(path.dirname(file), arrivingName());
      await assertCopiesFit([{ file: image, format: 'qcow2', dest: copy }]);
      await storageService.makeImage(copy, () => qemuImg(['convert', '-f', 'qcow2', '-O', 'qcow2', image, copy], { timeout: ALL_DAY }));
      download = { ...about, file: copy, sizeBytes: (await fs.stat(copy)).size, done: () => fs.unlink(copy).catch(() => {}) };
    }
    const id = randomUUID();
    ready.set(id, {
      download,
      unclaimed: setTimeout(() => {
        ready.delete(id);
        void download.done();
      }, UNCLAIMED_MS).unref(),
    });
    return id;
  } finally {
    if (!kept) release();
  }
}

/** Hands a download that was made ready to whoever has its ID, once. */
export function claimDiskDownload(id: string): DiskDownload | null {
  const found = ready.get(id);
  if (!found) return null;
  ready.delete(id);
  clearTimeout(found.unclaimed);
  return found.download;
}
