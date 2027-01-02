import fs from 'fs/promises';
import path from 'path';
import { config } from '../config.js';
import type { Iso, Template } from '../types.js';
import { type TraceEntry, execTraced } from './traceService.js';
import { validateVmUuid, validateFilename, validatePositiveInt } from '../lib/validate.js';
import { conflict, failureOf, HttpError, notFound } from '../lib/httpError.js';
import { makeFolder } from '../lib/makeFolder.js';
import { isLeftBehind, isOldDownload, moveFile } from '../lib/moveFile.js';
import { nextExtraDiskName } from '../lib/diskNames.js';
import { readQcow2Header, whyNotATemplate } from '../lib/qcow2.js';
import * as storageDirService from './storageDirService.js';
import type { StorageDir } from './storageDirService.js';
import { diskModes, openToQemu } from './storageHealth.js';
import { fileExists } from './diskChain.js';

const SCRATCH_DIR = path.join(config.storageRoot, '.uploads');

// Directories that aren't part of the storage-dir abstraction — they always
// live on the system root because libvirt needs them present even if a
// non-default storage dir's mount disappears (cloud-init seed.iso) or because
// they hold cross-VM state (virtpilot.db, upload scratch).
//
// The backup folder isn't one of them: it can be on a volume that isn't there
// right now, and making it then would put it, and every backup after, on the
// disk underneath. The first backup makes it.
export async function ensureSystemDirs(): Promise<void> {
  // 0770 lets libvirt-qemu (a member of the virtpilot group) write into these
  // dirs. The parent /var/lib/virtpilot stays 0750 (set by install.sh) so the
  // group can still traverse but can't see siblings.
  for (const dir of [config.vmsDir, config.cloudInitDir, SCRATCH_DIR]) {
    await fs.mkdir(dir, { recursive: true });
    await fs.chmod(dir, 0o770).catch(() => { /* unprivileged user can't chmod parent — install.sh sets it up */ });
  }
}

/**
 * Clears out what was on its way in when the service last stopped: half a file each, that nobody can
 * list or finish.
 */
export async function sweepArrivals(): Promise<void> {
  const namesIn = (folder: string) => fs.readdir(folder).catch(() => [] as string[]);
  const clear = async (folder: string, isRubbish: (name: string, file: string) => boolean | Promise<boolean>): Promise<void> => {
    for (const name of await namesIn(folder)) {
      const file = path.join(folder, name);
      if (await isRubbish(name, file)) await fs.unlink(file).catch(() => {});
    }
  };
  // multer's own names: 16 random bytes.
  await clear(SCRATCH_DIR, (name) => /^[0-9a-f]{32}$/.test(name));

  // The old name doesn't say whose it is. One that has stood still for an hour is nobody's any more.
  const isRubbish = async (name: string, file: string): Promise<boolean> => isLeftBehind(name)
    || (isOldDownload(name) && await fs.stat(file).then(({ mtimeMs }) => mtimeMs < Date.now() - 60 * 60_000, () => false));
  // A VM's UEFI settings are here, wherever its disks are.
  const ofVms = new Set([config.vmsDir]);
  for (const dir of await storageDirService.listDirs()) {
    for (const purpose of dir.purposes) {
      if (await storageDirService.whyUnreadable(dir, purpose)) continue;
      const folder = storageDirService.getSubfolder(dir, purpose);
      await clear(folder, isRubbish);
      if (purpose === 'vmDisks') ofVms.add(folder);
    }
  }
  for (const folder of ofVms) {
    for (const name of await namesIn(folder)) await clear(path.join(folder, name), isRubbish);
  }
}

// ─── Templates and ISOs ──────────────────────────────────────────────────────

interface Kind {
  purpose: 'templates' | 'isos';
  one: string;
  many: string;
  isListed: (name: string) => boolean;
}
const TEMPLATES: Kind = { purpose: 'templates', one: 'template', many: 'templates', isListed: storageDirService.isTemplateName };
const ISOS: Kind = { purpose: 'isos', one: 'ISO', many: 'ISOs', isListed: storageDirService.isIsoName };

async function readMeta(dir: string, filename: string): Promise<{ name?: string }> {
  try {
    const raw = await fs.readFile(path.join(dir, `${filename}.meta.json`), 'utf8');
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

/** Records what a template or ISO is called on its page, in a file beside it. */
async function writeDisplayName(file: string, name: string): Promise<void> {
  await fs.writeFile(`${file}.meta.json`, JSON.stringify({ name }), 'utf8');
}

interface Found { dir: StorageDir; absPath: string }

/**
 * Where a template or ISO is. Two storage directories can each hold one of the same name, so
 * `storageDirId` says which is meant, and without it a name that is in two of them is refused:
 * the first one found was deleted, moved or built on, whichever one was asked for (before 2.18.0).
 * One that isn't anywhere may still be in a folder that can't be read right now, which is a
 * different answer.
 */
async function find(kind: Kind, filenameRaw: string, storageDirId?: string): Promise<Found> {
  const filename = validateFilename(path.basename(filenameRaw));
  const dirs = storageDirId ? [await storageDirService.pickDir(kind.purpose, storageDirId)] : await storageDirService.getDirsForPurpose(kind.purpose);
  const found = new Map<string, Found>();
  const unreadable: string[] = [];
  for (const dir of dirs) {
    const why = await storageDirService.whyUnreadable(dir, kind.purpose);
    if (why) {
      unreadable.push(why);
      continue;
    }
    const absPath = path.join(storageDirService.getSubfolder(dir, kind.purpose), filename);
    if (!await fileExists(absPath)) continue;
    // Two directories can lead to one folder, and then it is one file.
    const identity = await storageDirService.identityOf(absPath);
    if (!found.has(identity)) found.set(identity, { dir, absPath });
  }
  const [first] = found.values();
  if (found.size > 1) {
    const names = [...found.values()].map(({ dir }) => `"${dir.name}"`);
    throw conflict(`There is more than one ${kind.one} called "${filename}", in ${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}. Say which storage directory is meant.`);
  }
  if (first) return first;
  if (unreadable.length > 0) throw new HttpError(503, `The ${kind.one} "${filename}" is in no folder that can be read right now. ${unreadable.join(' ')}`);
  throw notFound(`There is no ${kind.one} called "${filename}"${storageDirId ? ` in "${dirs[0].name}"` : ''}.`);
}

/** Every listed file of a kind, and in words which folders could not be read and so aren't in it. */
async function list<T>(kind: Kind, read: (file: { filename: string; absPath: string; name?: string; dir: StorageDir; stat: import('fs').Stats }) => T): Promise<{ files: T[]; unavailable: string[] }> {
  const files: T[] = [];
  const unavailable: string[] = [];
  const looked = new Set<string>();
  for (const dir of await storageDirService.getDirsForPurpose(kind.purpose)) {
    const why = await storageDirService.whyUnreadable(dir, kind.purpose);
    if (why) {
      unavailable.push(why);
      continue;
    }
    const folder = storageDirService.getSubfolder(dir, kind.purpose);
    const identity = await storageDirService.identityOf(folder);
    if (looked.has(identity)) continue;
    looked.add(identity);
    for (const filename of (await fs.readdir(folder).catch(() => [] as string[])).filter(kind.isListed)) {
      const absPath = path.join(folder, filename);
      const stat = await fs.stat(absPath).catch(() => null);
      // Gone since the folder was read.
      if (stat) files.push(read({ filename, absPath, name: (await readMeta(folder, filename)).name, dir, stat }));
    }
  }
  return { files, unavailable };
}

const inGb = (bytes: number): number => Math.round((bytes / 1073741824) * 100) / 100;

export async function listTemplates(): Promise<{ templates: Template[]; unavailable: string[] }> {
  const { files, unavailable } = await list(TEMPLATES, ({ filename, absPath, name, dir, stat }): Template => ({
    name: name ?? filename.replace(/\.(qcow2|img)$/, ''),
    filename,
    path: absPath,
    sizeGb: inGb(stat.size),
    // NFS keeps no time of creation, and says 1970.
    createdAt: new Date(stat.birthtimeMs || stat.mtimeMs).toISOString(),
    storageDirId: dir.id,
    storageDirName: dir.name,
  }));
  return { templates: files, unavailable };
}

export async function listIsos(): Promise<{ isos: Iso[]; unavailable: string[] }> {
  const { files, unavailable } = await list(ISOS, ({ filename, absPath, name, dir, stat }): Iso => ({
    name: name ?? filename.replace(/\.iso$/, ''),
    filename,
    path: absPath,
    sizeGb: inGb(stat.size),
    storageDirId: dir.id,
    storageDirName: dir.name,
  }));
  return { isos: files, unavailable };
}

export const resolveTemplatePath = async (filename: string, storageDirId?: string): Promise<string> => (await find(TEMPLATES, filename, storageDirId)).absPath;
export const resolveIsoPath = async (filename: string, storageDirId?: string): Promise<string> => (await find(ISOS, filename, storageDirId)).absPath;

async function setDisplayName(kind: Kind, filename: string, storageDirId: string | undefined, name: string): Promise<void> {
  const { absPath, dir } = await find(kind, filename, storageDirId);
  await storageDirService.assertReady(dir, kind.purpose);
  await writeDisplayName(absPath, name);
}
export const setTemplateDisplayName = (filename: string, storageDirId: string | undefined, name: string): Promise<void> => setDisplayName(TEMPLATES, filename, storageDirId, name);
export const setIsoDisplayName = (filename: string, storageDirId: string | undefined, name: string): Promise<void> => setDisplayName(ISOS, filename, storageDirId, name);

/** Whether anything reads a file is for the caller to have asked: a VM's disk is no good without its template. */
async function deleteFile(kind: Kind, filename: string, storageDirId?: string): Promise<void> {
  const { absPath, dir } = await find(kind, filename, storageDirId);
  await storageDirService.assertReady(dir, kind.purpose);
  await fs.unlink(absPath);
  await fs.unlink(`${absPath}.meta.json`).catch(() => { /* it had no name of its own */ });
}
export const deleteTemplate = (filename: string, storageDirId?: string): Promise<void> => deleteFile(TEMPLATES, filename, storageDirId);
export const deleteIso = (filename: string, storageDirId?: string): Promise<void> => deleteFile(ISOS, filename, storageDirId);

/** Where a new file of a kind will go, refused if there is one of that name and it isn't to be replaced. */
export async function destinationFor(
  purpose: Kind['purpose'], dir: StorageDir, filename: string, overwrite: boolean,
): Promise<string> {
  const kind = purpose === 'isos' ? ISOS : TEMPLATES;
  const dest = path.join(await storageDirService.prepareSubfolder(dir, purpose), filename);
  if (!overwrite && await fileExists(dest)) {
    throw conflict(`${purpose === 'isos' ? 'An' : 'A'} ${kind.one} named "${filename}" already exists in "${dir.name}". Delete the existing ${kind.one} first.`);
  }
  return dest;
}

/**
 * Puts a file that has fully arrived in its place, where VMs can read it, with the name it is to go
 * by if it was given one. It is there and usable by then, so failing over that name would only
 * mislead: it goes by its file name instead. `stillFree` refuses to replace one that something reads.
 * It is asked at the last moment, as a VM can be made from the old one while the new one arrives.
 */
export async function settle(arrived: string, dest: string, opts: { overwrite: boolean; stillFree: () => Promise<void>; displayName?: unknown }): Promise<void> {
  const { overwrite, stillFree, displayName } = opts;
  if (overwrite) await stillFree();
  await moveFile(arrived, dest, { replace: overwrite, ...(overwrite ? { beforeSourceGoes: stillFree } : {}) });
  await openToQemu(dest);
  if (typeof displayName !== 'string' || !displayName.trim()) return;
  await writeDisplayName(dest, displayName.trim()).catch((err: unknown) => console.warn(`[storage] The display name of ${dest} was not saved: ${String(err)}`));
}

/** Refuses an image that can't be a template, before anything that would open more than its first bytes. */
export async function assertTemplateImage(file: string): Promise<void> {
  const why = await whyNotATemplate(file);
  if (why) throw new HttpError(422, why);
}

interface MoveResult {
  oldPath: string;
  newPath: string;
  fromDir: StorageDir;
  toDir: StorageDir;
}

/** `stillFree` refuses if something reads it. Asked again before the original goes, as a VM can be made from it while it is copied. */
async function moveListed(kind: Kind, filenameRaw: string, storageDirId: string | undefined, targetStorageDirId: string, stillFree: () => Promise<void>): Promise<MoveResult> {
  const { dir, absPath } = await find(kind, filenameRaw, storageDirId);
  const filename = path.basename(absPath);
  const toDir = await storageDirService.pickDir(kind.purpose, targetStorageDirId);
  if (toDir.id === dir.id) throw conflict(`"${filename}" is already in "${toDir.name}".`);
  await storageDirService.assertReady(dir, kind.purpose);
  const newPath = await destinationFor(kind.purpose, toDir, filename, false);
  await stillFree();
  await moveFile(absPath, newPath, { beforeSourceGoes: stillFree });
  await openToQemu(newPath);
  // Its display name. The file has moved, so failing over this would only mislead: it goes by its file name instead.
  await moveFile(`${absPath}.meta.json`, `${newPath}.meta.json`, { replace: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') console.warn(`[storage] The display name of ${filename} was not moved with it: ${String(err)}`);
  });
  return { oldPath: absPath, newPath, fromDir: dir, toDir };
}
export const moveTemplate = (filename: string, storageDirId: string | undefined, to: string, stillFree: () => Promise<void>): Promise<MoveResult> => moveListed(TEMPLATES, filename, storageDirId, to, stillFree);
export const moveIso = (filename: string, storageDirId: string | undefined, to: string, stillFree: () => Promise<void>): Promise<MoveResult> => moveListed(ISOS, filename, storageDirId, to, stillFree);

// ─── VM disks ────────────────────────────────────────────────────────────────

/** A VM's folder in a storage dir, made if need be, and open to qemu. */
export async function prepareVmFolder(dir: StorageDir, vmUuidRaw: string): Promise<string> {
  const folder = path.join(await storageDirService.prepareSubfolder(dir, 'vmDisks'), validateVmUuid(vmUuidRaw));
  await makeFolder(folder);
  await fs.chmod(folder, (await diskModes(folder)).folder).catch(() => {});
  return folder;
}

/**
 * Claims a name for a new image by making the file, so that two requests can never settle on one
 * and nothing is ever written over a disk that is there. qemu-img then fills it in, as whichever
 * user it runs, and it stays VirtPilot's own. A failure takes the file away again.
 */
export async function makeImage(file: string, fill: () => Promise<unknown>): Promise<void> {
  try {
    await (await fs.open(file, 'wx', 0o660)).close();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw conflict(`There is already a file at ${file}, which may be another disk, so nothing was written.`);
    throw err;
  }
  try {
    await openToQemu(file);
    await fill();
  } catch (err) {
    await fs.unlink(file).catch(() => {});
    if (failureOf(err).status === 507) throw new HttpError(507, `There is no space left on the disk that holds ${path.dirname(file)}.`, err);
    throw err;
  }
}

export async function createVmDisk(
  vmUuidRaw: string,
  templatePath: string,
  diskGbRaw: number,
  storageDirId: string | undefined,
  trace: TraceEntry[] = [],
): Promise<string> {
  const vmUuid = validateVmUuid(vmUuidRaw);
  const diskGb = validatePositiveInt(diskGbRaw, 65536, 'disk size');
  await assertTemplateRoom(templatePath, diskGb);
  const dir = await storageDirService.pickDir('vmDisks', storageDirId);
  const diskPath = path.join(await prepareVmFolder(dir, vmUuid), 'disk.qcow2');
  await makeImage(diskPath, () => execTraced(
    'qemu-img',
    ['create', '-f', 'qcow2', '-b', templatePath, '-F', 'qcow2', '-o', `size=${diskGb}G`, diskPath],
    trace,
  ));
  await storageDirService.recordDiskLocation(vmUuid, 'disk.qcow2', dir.id);
  return diskPath;
}

/**
 * Refuses a template no VM can be built on, and a disk smaller than the template's own: that cuts
 * the end off its file system. A template put there by hand hasn't been through an upload's checks.
 */
export async function assertTemplateRoom(templatePath: string, diskGb: number): Promise<void> {
  await assertTemplateImage(templatePath);
  const { virtualSizeBytes } = (await readQcow2Header(templatePath))!;
  const neededGb = Math.ceil(virtualSizeBytes / 1024 ** 3);
  if (diskGb < neededGb) throw new HttpError(400, `This template needs a disk of at least ${neededGb} GB, the size it was made with.`);
}

export async function createBlankPrimaryDisk(
  vmUuidRaw: string,
  sizeGbRaw: number,
  storageDirId: string | undefined,
  trace: TraceEntry[] = [],
): Promise<string> {
  const vmUuid = validateVmUuid(vmUuidRaw);
  const sizeGb = validatePositiveInt(sizeGbRaw, 65536, 'disk size');
  const dir = await storageDirService.pickDir('vmDisks', storageDirId);
  const diskPath = path.join(await prepareVmFolder(dir, vmUuid), 'disk.qcow2');
  await makeImage(diskPath, () => execTraced('qemu-img', ['create', '-f', 'qcow2', diskPath, `${sizeGb}G`], trace));
  await storageDirService.recordDiskLocation(vmUuid, 'disk.qcow2', dir.id);
  return diskPath;
}

/**
 * A new empty disk for a VM, under a name none of its files has in any folder: a disk that was
 * detached is still there, and a backup keeps a VM's disks by name. `alsoTaken` are names nothing here
 * can see, or null if they can't be found out, and then it gets one there can't have been.
 */
export async function createBlankDisk(
  vmUuidRaw: string,
  sizeGbRaw: number,
  storageDirId: string | undefined,
  alsoTaken: Iterable<string> | null,
  trace: TraceEntry[] = [],
): Promise<{ diskPath: string; filename: string; dir: StorageDir }> {
  const vmUuid = validateVmUuid(vmUuidRaw);
  const sizeGb = validatePositiveInt(sizeGbRaw, 65536, 'disk size');
  const dir = await storageDirService.pickDir('vmDisks', storageDirId);
  const taken = new Set(alsoTaken ?? []);
  for (const loc of await storageDirService.listDiskLocationsForVm(vmUuid)) taken.add(loc.diskFilename);
  for (const { files } of await vmFolders(vmUuid)) for (const file of files) taken.add(file);
  const folder = await prepareVmFolder(dir, vmUuid);
  const filename = alsoTaken ? nextExtraDiskName(taken) : `extra-disk-${Date.now()}.qcow2`;
  const diskPath = path.join(folder, filename);
  await makeImage(diskPath, () => execTraced('qemu-img', ['create', '-f', 'qcow2', diskPath, `${sizeGb}G`], trace));
  await storageDirService.recordDiskLocation(vmUuid, filename, dir.id);
  return { diskPath, filename, dir };
}

/** A VM's folders across the storage dirs that can be read, with what is in each. */
export async function vmFolders(vmUuidRaw: string): Promise<Array<{ dir: StorageDir; folder: string; files: string[] }>> {
  const vmUuid = validateVmUuid(vmUuidRaw);
  const found: Array<{ dir: StorageDir; folder: string; files: string[] }> = [];
  for (const dir of await storageDirService.getDirsForPurpose('vmDisks')) {
    if (await storageDirService.whyUnreadable(dir, 'vmDisks')) continue;
    const folder = path.join(storageDirService.getVmDisksSubdir(dir), vmUuid);
    const files = await fs.readdir(folder).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (files) found.push({ dir, folder, files });
  }
  return found;
}

/**
 * Reserves the path a VM disk will live at, without creating the image.
 *
 * Used by the clone and restore-into-a-new-VM flows, where the image is written
 * by something other than a fresh `qemu-img create` — a libvirt backup job, or
 * a chain-flattening convert. Recording the location up front means a failure
 * part-way still leaves `deleteVmDir` able to find and remove the debris.
 */
export async function prepareVmDiskPath(
  vmUuidRaw: string,
  filenameRaw: string,
  storageDirId: string | undefined,
): Promise<string> {
  const vmUuid = validateVmUuid(vmUuidRaw);
  const filename = validateFilename(path.basename(filenameRaw));
  const dir = await storageDirService.pickDir('vmDisks', storageDirId);
  const folder = await prepareVmFolder(dir, vmUuid);
  await storageDirService.recordDiskLocation(vmUuid, filename, dir.id);
  return path.join(folder, filename);
}

/** The storage dirs that hold a VM's disks. */
async function dirsOf(vmUuid: string): Promise<StorageDir[]> {
  const ids = new Set((await storageDirService.listDiskLocationsForVm(vmUuid)).map((loc) => loc.storageDirId));
  return (await storageDirService.listDirs()).filter((dir) => ids.has(dir.id));
}

/** The folders that are deleted with a VM, whether they can be reached or not. */
export async function ownFolders(vmUuid: string): Promise<string[]> {
  return [getSystemVmDir(vmUuid), ...(await dirsOf(vmUuid)).map((dir) => path.join(storageDirService.getVmDisksSubdir(dir), vmUuid))];
}

/** Refuses, in words, while a folder holding one of a VM's disks can't be written to: its disks couldn't be deleted, only forgotten. */
export async function assertVmDisksReachable(vmUuidRaw: string): Promise<void> {
  for (const dir of await dirsOf(validateVmUuid(vmUuidRaw))) await storageDirService.assertReady(dir, 'vmDisks');
}

/**
 * Deletes a VM's disks and everything else kept for it. A disk that could not be deleted stays on
 * record, so it can still be found, and is named in what comes back. `forget` drops the record of
 * those as well, for a volume that is never coming back.
 */
export async function deleteVmDir(vmUuidRaw: string, opts: { forget?: boolean } = {}): Promise<{ left: string[] }> {
  const vmUuid = validateVmUuid(vmUuidRaw);
  /** By its path, why each file is still there. */
  const left = new Map<string, string>();
  const folders = new Set<string>();
  for (const loc of await storageDirService.listDiskLocationsForVm(vmUuid)) {
    const dir = await storageDirService.getDir(loc.storageDirId);
    const folder = dir && path.join(storageDirService.getVmDisksSubdir(dir), vmUuid);
    try {
      if (dir && folder) {
        await storageDirService.assertReady(dir, 'vmDisks');
        await fs.rm(path.join(folder, loc.diskFilename), { force: true });
        folders.add(folder);
      }
    } catch (err) {
      left.set(folder ? path.join(folder, loc.diskFilename) : loc.diskFilename, failureOf(err).error);
      if (!opts.forget) continue;
    }
    await storageDirService.deleteDiskLocation(vmUuid, loc.diskFilename);
  }
  // The layers its snapshots made are in there too, and are on no record.
  for (const folder of folders) await removeFolder(folder, left);

  // System-root vmDir holds NVRAM + name.txt. The name is all that says whose a disk left behind is.
  if (left.size === 0 || opts.forget) await removeFolder(getSystemVmDir(vmUuid), left);
  return { left: [...left].map(([file, why]) => (why.includes(file) ? why : `${file}: ${why}`)) };
}

/** Deletes a folder with all that is in it, as far as that goes, and adds what is left to `left`, by its path and with the reason. */
async function removeFolder(folder: string, left: Map<string, string>): Promise<void> {
  const before = left.size;
  const keep = (file: string) => (err: NodeJS.ErrnoException) => {
    // NFS gives a file that somebody still has open a name like this, and takes it away once they are done.
    if (err.code !== 'ENOENT' && !left.has(file) && !path.basename(file).startsWith('.nfs')) left.set(file, failureOf(err).error);
  };
  for (const entry of await fs.readdir(folder, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => (keep(folder)(err), []))) {
    const file = path.join(folder, entry.name);
    if (entry.isDirectory()) await removeFolder(file, left);
    else await fs.unlink(file).catch(keep(file));
  }
  if (left.size === before) await fs.rmdir(folder).catch((err: NodeJS.ErrnoException) => err.code === 'ENOTEMPTY' || keep(folder)(err));
}

// NVRAM and name.txt live on the system root, not on a registered storage
// dir. Keeping these on local disk means the VM can still boot if a non-default
// storage dir's mount disappears (libvirt would still fail to open the disk
// itself, but the firmware/UEFI plumbing won't be the failure point).
export function getSystemVmDir(vmUuid: string): string {
  const safe = validateVmUuid(vmUuid);
  return path.join(config.vmsDir, safe);
}

export async function ensureSystemVmDir(vmUuid: string): Promise<string> {
  const dir = getSystemVmDir(vmUuid);
  await makeFolder(dir);
  await fs.chmod(dir, (await diskModes(dir)).folder).catch(() => {});
  return dir;
}

// Marker file that records the VM's user-typed name. Operators sshing into the
// host see UUID-named directories; this lets them `cat name.txt` to identify
// which VM each dir belongs to without going through libvirt or the dashboard.
export async function writeVmNameMarker(vmUuidRaw: string, name: string): Promise<void> {
  const dir = await ensureSystemVmDir(vmUuidRaw);
  await fs.writeFile(path.join(dir, 'name.txt'), name + '\n', 'utf8');
}

// ─── Moving a VM's disk ──────────────────────────────────────────────────────

export interface VmDiskMovePlan {
  vmUuid: string;
  diskFilename: string;
  oldPath: string;
  newPath: string;
  fromDir: StorageDir;
  toDir: StorageDir;
}

// Plan a VM disk move without touching the file or the DB. Used by the route
// layer to pre-validate the move (compute paths, then dry-run the libvirt XML
// rewrite) before any state changes. Throws on validation failures so the
// route can return 4xx without partial state.
export async function planVmDiskMove(
  vmUuid: string,
  diskFilename: string,
  targetStorageDirId: string,
): Promise<VmDiskMovePlan> {
  const safeUuid = validateVmUuid(vmUuid);
  const safeFilename = validateFilename(path.basename(diskFilename));

  const loc = (await storageDirService.listDiskLocationsForVm(safeUuid)).find((l) => l.diskFilename === safeFilename);
  const fromDir = loc && await storageDirService.getDir(loc.storageDirId);
  if (!fromDir) throw notFound(`VirtPilot has no disk called ${safeFilename} for this VM.`);
  const toDir = await storageDirService.pickDir('vmDisks', targetStorageDirId);
  if (toDir.id === fromDir.id) throw conflict(`The disk is already in "${toDir.name}".`);
  await storageDirService.assertReady(fromDir, 'vmDisks');
  await storageDirService.assertReady(toDir, 'vmDisks');

  const oldPath = path.join(storageDirService.getVmDisksSubdir(fromDir), safeUuid, safeFilename);
  const newPath = path.join(storageDirService.getVmDisksSubdir(toDir), safeUuid, safeFilename);
  if (!await fileExists(oldPath)) throw conflict(`The disk's file is missing: ${oldPath}`);
  if (await fileExists(newPath)) throw conflict(`"${toDir.name}" already has a disk called ${safeFilename} for this VM.`);
  return { vmUuid: safeUuid, diskFilename: safeFilename, oldPath, newPath, fromDir, toDir };
}

const removeIfEmpty = (folder: string): Promise<void> => fs.rmdir(folder).catch(() => { /* something else is in it */ });

// Execute a previously-planned move: physical file move + DB row update +
// empty-folder cleanup. Caller wraps libvirt-XML side effects around this so
// failures can be rolled back via rollbackVmDiskMove.
export async function executeVmDiskMove(plan: VmDiskMovePlan, beforeOriginalGoes?: () => Promise<void>): Promise<void> {
  await prepareVmFolder(plan.toDir, plan.vmUuid);
  try {
    await moveFile(plan.oldPath, plan.newPath, { beforeSourceGoes: beforeOriginalGoes });
  } catch (err) {
    await removeIfEmpty(path.dirname(plan.newPath));
    throw err;
  }
  await openToQemu(plan.newPath);
  try {
    await storageDirService.recordDiskLocation(plan.vmUuid, plan.diskFilename, plan.toDir.id);
  } catch (err) {
    // SQL write failed after file move — undo the move so the caller can
    // surface a clean failure rather than leaving the disk untracked.
    await moveFile(plan.newPath, plan.oldPath).catch(() => { /* best-effort */ });
    throw err;
  }
  await removeIfEmpty(path.dirname(plan.oldPath));
}

// Reverse a successfully-executed move. Used when domain XML application
// fails after the file + DB have already been updated.
export async function rollbackVmDiskMove(plan: VmDiskMovePlan): Promise<void> {
  await prepareVmFolder(plan.fromDir, plan.vmUuid);
  await moveFile(plan.newPath, plan.oldPath);
  await openToQemu(plan.oldPath);
  await storageDirService.recordDiskLocation(plan.vmUuid, plan.diskFilename, plan.fromDir.id);
  await removeIfEmpty(path.dirname(plan.newPath));
}
