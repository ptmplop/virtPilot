import fs from 'fs/promises';
import path from 'path';
import { randomUUID } from 'crypto';
import type { Database } from 'better-sqlite3';
import { config } from '../config.js';
import { getDb } from './db.js';
import { ValidationError, validateVmUuid, validateFilename } from '../lib/validate.js';
import { disksAmong } from '../lib/diskNames.js';
import { conflict, failureOf, notFound } from '../lib/httpError.js';
import { closedToVms, SUBFOLDERS, whyNotAStorageFolder } from '../lib/storagePaths.js';
import { isNfs, mountOf, readMounts } from '../lib/mountInfo.js';
import { makeFolder } from '../lib/makeFolder.js';
import { arrivingName } from '../lib/moveFile.js';
import { assertFileAnswers, assertFolderReady, canRead, diskModes, folderHealth, forgetMounts, openToQemu, openWayTo, takeBack, useWithoutMount, type Folder, type FolderHealth, type FolderState } from './storageHealth.js';
import { qemuImg, run } from './safeExec.js';

export type StorageDirPurpose = 'templates' | 'isos' | 'vmDisks';
const PURPOSES: readonly StorageDirPurpose[] = ['templates', 'isos', 'vmDisks'];

export interface StorageDir {
  id: string;
  name: string;
  path: string;
  purposes: StorageDirPurpose[];
  isDefaultTemplates: boolean;
  isDefaultIsos: boolean;
  isDefaultVmDisks: boolean;
  createdAt: string;
}

export interface StorageDirUsage {
  totalBytes: number;
  freeBytes: number;
  usedByVirtpilotBytes: number;
  /** Its files can be read. */
  healthy: boolean;
  state: FolderState;
  /** What is wrong, in words, when it isn't healthy. */
  error?: string;
  /** What doesn't stop VirtPilot but may stop a VM, looked at again on every refresh. */
  warnings: string[];
}

interface StorageDirRow {
  id: string;
  name: string;
  path: string;
  purposes: string;
  is_default_templates: number;
  is_default_isos: number;
  is_default_vm_disks: number;
  created_at: number;
}

const DEFAULT_COLUMN: Record<StorageDirPurpose, 'is_default_templates' | 'is_default_isos' | 'is_default_vm_disks'> = {
  templates: 'is_default_templates',
  isos: 'is_default_isos',
  vmDisks: 'is_default_vm_disks',
};

function rowToDir(row: StorageDirRow): StorageDir {
  let purposes: StorageDirPurpose[] = [];
  try {
    const parsed = JSON.parse(row.purposes) as unknown;
    if (Array.isArray(parsed)) purposes = parsed.filter((p): p is StorageDirPurpose => PURPOSES.includes(p));
  } catch {
    // ignore — fall through to empty list
  }
  return {
    id: row.id,
    name: row.name,
    path: row.path,
    purposes,
    isDefaultTemplates: row.is_default_templates === 1,
    isDefaultIsos: row.is_default_isos === 1,
    isDefaultVmDisks: row.is_default_vm_disks === 1,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

// `vms/` is shared with the system-root vmsDir for the default storage dir
// (they're literally the same folder); for non-default dirs only the disk
// files live there, NVRAM and name.txt stay at config.vmsDir.
export function getSubfolder(dir: StorageDir, purpose: StorageDirPurpose): string {
  return path.join(dir.path, SUBFOLDERS[purpose]);
}
export const getTemplatesSubdir = (dir: StorageDir): string => getSubfolder(dir, 'templates');
export const getIsosSubdir = (dir: StorageDir): string => getSubfolder(dir, 'isos');
export const getVmDisksSubdir = (dir: StorageDir): string => getSubfolder(dir, 'vmDisks');

// ─── Whether it is there ─────────────────────────────────────────────────────

// Asked about the subfolder itself: a volume can be mounted on just that.
const folderOf = (dir: StorageDir, purpose?: StorageDirPurpose): Folder => (purpose
  ? { label: `"${dir.name}"`, path: getSubfolder(dir, purpose), madeIn: dir.path }
  : { label: `"${dir.name}"`, path: dir.path });

/** The first thing wrong with a folder or with what is mounted inside it. */
async function dirHealth(dir: StorageDir): Promise<FolderHealth> {
  const whole = await folderHealth(folderOf(dir));
  if (whole.state !== 'ok') return whole;
  for (const purpose of dir.purposes) {
    const part = await folderHealth(folderOf(dir, purpose));
    if (part.state !== 'ok') return { ...part, totalBytes: whole.totalBytes, freeBytes: whole.freeBytes };
  }
  return whole;
}

/** What is wrong with where a folder keeps one kind of file, in words, or null if they can be read. */
export async function whyUnreadable(dir: StorageDir, purpose: StorageDirPurpose): Promise<string | null> {
  const health = await folderHealth(folderOf(dir, purpose));
  return canRead(health) ? null : health.words;
}

/** Refuses, in words, if it can't be written to right now, or read when that is all that's wanted. */
export async function assertReady(dir: StorageDir, purpose: StorageDirPurpose, opts: { toRead?: boolean } = {}): Promise<void> {
  await assertFolderReady(folderOf(dir, purpose), opts);
}

/** The registered folder a file is in, and what that part of it is for. Null for a file anywhere else. */
export async function holding(file: string): Promise<{ dir: StorageDir; purpose: StorageDirPurpose } | null> {
  for (const dir of await listDirs()) {
    const purpose = dir.purposes.find((p) => file.startsWith(`${getSubfolder(dir, p)}/`));
    if (purpose) return { dir, purpose };
  }
  return null;
}

/** Whether VMs have their disks on the disk a folder is on, so that filling it would stop them. */
export async function sharesDiskWithVms(folder: string): Promise<boolean> {
  const { dev } = await fs.stat(folder);
  for (const dir of await getDirsForPurpose('vmDisks')) {
    if (await whyUnreadable(dir, 'vmDisks')) continue;
    if ((await fs.stat(getVmDisksSubdir(dir)).catch(() => null))?.dev === dev) return true;
  }
  return false;
}

/**
 * Refuses, in words, to go near a file whose storage isn't there for it right now. Asked before
 * whether the file is there: on a volume that isn't mounted, every file looks deleted. Asked before
 * anything opens a VM's disk, too, so it is also where one that libvirt left to root is taken back.
 */
export async function assertFileReady(file: string, opts: { toRead?: boolean } = { toRead: true }): Promise<void> {
  const at = await holding(file);
  if (!at) return assertFileAnswers(file);
  await assertReady(at.dir, at.purpose, opts);
  if (at.purpose === 'vmDisks') await takeBack(file);
}

/**
 * What tells a file or a folder from every other, whichever path leads to it: a folder can be a link,
 * or be mounted in two places. One that isn't there, or can't be looked at, goes by its path.
 */
export async function identityOf(file: string): Promise<string> {
  try {
    await assertFileReady(file);
    const { dev, ino } = await fs.stat(file, { bigint: true });
    return `${dev}:${ino}`;
  } catch {
    return path.normalize(file);
  }
}

/**
 * The subfolder for one kind of file, made if need be. VMs reach what is in it through VirtPilot's
 * group, or on a share through what everyone may do, whatever umask or setgid it was made under.
 */
export async function prepareSubfolder(dir: StorageDir, purpose: StorageDirPurpose): Promise<string> {
  await assertReady(dir, purpose);
  const sub = getSubfolder(dir, purpose);
  await makeFolder(sub);
  const modes = await diskModes(sub);
  // Refused when someone else made it, which is what the warnings on it are for.
  if (process.getuid && process.getgid) await fs.chown(sub, process.getuid(), process.getgid()).catch(() => {});
  await fs.chmod(sub, modes.folder).catch(() => {});
  return sub;
}

// ─── Whether VMs can use it ──────────────────────────────────────────────────

interface Looked { stamp: string; at: number; warnings: string[] }
const looked = new Map<string, Looked>();
const LOOK_AGAIN_MS = 60_000;

const quoted = (p: string): string => (/^[A-Za-z0-9/._-]+$/.test(p) ? p : `'${p}'`);

/**
 * What would stop a VM using this folder's files. Found out by trying: a small image is made in
 * each subfolder and opened as qemu's own user, which is the only answer that takes in access
 * lists, squashed shares and whatever else is in the way.
 */
async function accessWarnings(dir: StorageDir): Promise<string[]> {
  const real = await fs.realpath(dir.path);
  const mounts = readMounts();
  const onNfs = (p: string) => isNfs(mountOf(mounts, p)?.fsType);
  const subs = dir.purposes.map((purpose) => ({ purpose, path: path.join(real, SUBFOLDERS[purpose]) }));
  for (const sub of subs) await openWayTo(sub.path);
  const steps = [];
  for (const p of [...ancestors(real), ...subs.map((sub) => sub.path)]) {
    const stat = await fs.stat(p).catch(() => null);
    if (stat) steps.push({ path: p, mode: stat.mode, gid: stat.gid, uid: stat.uid });
  }
  // Nothing has changed since the last look, so neither has the answer. A fault is looked at again sooner.
  const stamp = JSON.stringify([steps, dir.purposes, mountOf(mounts, real)?.source]);
  const last = looked.get(dir.id);
  if (last && last.stamp === stamp && (last.warnings.length === 0 || Date.now() - last.at < LOOK_AGAIN_MS)) return last.warnings;

  const warnings: string[] = [];
  const closed = closedToVms(steps, process.getgid?.() ?? -1, onNfs);
  if (closed) {
    warnings.push(onNfs(closed)
      ? `VMs may not be able to use files here. On an NFS share libvirt is nobody, unless the storage server says otherwise, and ${closed} is closed to it. On the storage server, run chmod o+x on that folder, or share it with this host as no_root_squash.`
      : `VMs can't use files here: ${closed} is closed to libvirt-qemu, the user they run as. On the host, run: sudo chmod o+x ${quoted(closed)}`);
  } else {
    for (const sub of subs) {
      // One that was deleted is made again when there is something to put in it.
      if (!steps.some((step) => step.path === sub.path)) continue;
      const failed = await tryAsQemu(sub.path, sub.purpose === 'vmDisks');
      if (failed) warnings.push(failed);
    }
  }
  looked.set(dir.id, { stamp, at: Date.now(), warnings });
  return warnings;
}

function ancestors(real: string): string[] {
  const out = [real];
  while (out[0] !== '/') out.unshift(path.dirname(out[0]));
  return out;
}

async function tryAsQemu(folder: string, toWrite: boolean): Promise<string | null> {
  const probe = path.join(folder, arrivingName());
  // The end of what the tool says is the reason. The rest is about a file nobody has heard of.
  const why = (err: unknown) => {
    const { stderr, killed } = err as { stderr?: unknown; killed?: unknown };
    return killed ? 'no answer' : String(stderr ?? '').trim().replace(/\.$/, '').split(': ').pop() || failureOf(err).error;
  };
  try {
    await run('qemu-img', ['create', '-q', '-f', 'qcow2', probe, '1M'], { timeout: 30_000 });
  } catch (err) {
    await fs.unlink(probe).catch(() => {});
    return `VirtPilot can't write in ${folder} (${why(err)}).`;
  }
  try {
    await openToQemu(probe);
    await qemuImg(toWrite ? ['resize', '-q', '-f', 'qcow2', probe, '2M'] : ['info', '-f', 'qcow2', probe], { timeout: 30_000 });
    return null;
  } catch (err) {
    return `VMs can't use files in ${folder}: libvirt-qemu, the user they run as, could not open one there (${why(err)}).`;
  } finally {
    await fs.unlink(probe).catch(() => {});
  }
}

// ─── The registered folders ──────────────────────────────────────────────────

export async function listDirs(): Promise<StorageDir[]> {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM storage_dirs ORDER BY created_at ASC').all() as StorageDirRow[];
  return rows.map(rowToDir);
}

export async function getDir(id: string): Promise<StorageDir | null> {
  const db = getDb();
  const row = db.prepare('SELECT * FROM storage_dirs WHERE id = ?').get(id) as StorageDirRow | undefined;
  return row ? rowToDir(row) : null;
}

export async function getDirsForPurpose(purpose: StorageDirPurpose): Promise<StorageDir[]> {
  const dirs = await listDirs();
  return dirs.filter((d) => d.purposes.includes(purpose));
}

export async function getDefaultDirFor(purpose: StorageDirPurpose): Promise<StorageDir | null> {
  const dirs = await getDirsForPurpose(purpose);
  if (dirs.length === 0) return null;
  const defaultFlag =
    purpose === 'templates' ? 'isDefaultTemplates' :
    purpose === 'isos' ? 'isDefaultIsos' : 'isDefaultVmDisks';
  return dirs.find((d) => d[defaultFlag]) ?? dirs[0];
}

const HOLDS: Record<StorageDirPurpose, string> = { templates: 'templates', isos: 'ISOs', vmDisks: 'VM disks' };

/** The folder to put something in: the one asked for, which has to be for that, or the default. */
export async function pickDir(purpose: StorageDirPurpose, idRaw?: unknown): Promise<StorageDir> {
  const id = typeof idRaw === 'string' ? idRaw.trim() : '';
  if (!id) {
    const fallback = await getDefaultDirFor(purpose);
    if (!fallback) throw conflict(`No storage directory is set to hold ${HOLDS[purpose]}. Add one, or edit one you have, on the Storage page.`);
    return fallback;
  }
  const dir = await getDir(id);
  if (!dir) throw notFound('There is no such storage directory.');
  if (!dir.purposes.includes(purpose)) throw conflict(`"${dir.name}" is not set to hold ${HOLDS[purpose]}. Change that on the Storage page.`);
  return dir;
}

// First-boot seed: create a row pointing at config.storageRoot so existing
// installs (and fresh installs) keep working without the operator touching
// the new Storage page. Idempotent — does nothing once any rows exist.
export async function seedDefault(): Promise<void> {
  const db = getDb();
  const count = (db.prepare('SELECT COUNT(*) as c FROM storage_dirs').get() as { c: number }).c;
  if (count > 0) return;
  const dir: StorageDir = {
    id: randomUUID(), name: 'Local', path: config.storageRoot, purposes: ['isos', 'templates', 'vmDisks'],
    isDefaultTemplates: true, isDefaultIsos: true, isDefaultVmDisks: true, createdAt: '',
  };
  const disks = await disksIn(dir);
  db.transaction(() => {
    db.prepare(`
      INSERT INTO storage_dirs (id, name, path, purposes, is_default_templates, is_default_isos, is_default_vm_disks, created_at)
      VALUES (?, ?, ?, ?, 1, 1, 1, ?)
    `).run(dir.id, dir.name, dir.path, JSON.stringify(dir.purposes), Date.now());
    adopt(db, dir, disks);
  })();
}

type FoundDisk = Pick<DiskLocation, 'vmUuid' | 'diskFilename'>;

/**
 * The VM disks that are in a folder already when it is registered: a new database has none on record,
 * and one that isn't can't be moved, downloaded or deleted. Only of VMs this host has a folder for, as
 * the volume can be another host's too, and whatever is on record has a delete button.
 */
async function disksIn(dir: StorageDir): Promise<FoundDisk[]> {
  if (await whyUnreadable(dir, 'vmDisks')) return [];
  const found: FoundDisk[] = [];
  for (const vmUuid of (await fs.readdir(config.vmsDir).catch(() => [] as string[])).filter((name) => /^[0-9a-f-]{36}$/.test(name))) {
    const names = await fs.readdir(path.join(getVmDisksSubdir(dir), vmUuid)).catch(() => [] as string[]);
    found.push(...disksAmong(names, vmUuid).map((diskFilename) => ({ vmUuid, diskFilename })));
  }
  return found;
}

/** Puts them on record, but for a name that is there already: that VM's disk is somewhere else, and this is a copy. */
function adopt(db: Database, dir: StorageDir, disks: readonly FoundDisk[]): void {
  const add = db.prepare('INSERT OR IGNORE INTO vm_disk_locations (vm_uuid, disk_filename, storage_dir_id) VALUES (?, ?, ?)');
  for (const { vmUuid, diskFilename } of disks) add.run(vmUuid, diskFilename, dir.id);
}

type SetDefault = { templates?: boolean; isos?: boolean; vmDisks?: boolean };

interface CreateDirInput {
  name: string;
  path: string;
  purposes: StorageDirPurpose[];
  setDefault?: SetDefault;
}

function checkName(db: Database, raw: unknown, exceptId = ''): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new ValidationError('name', raw, 'a storage directory needs one');
  const name = raw.trim();
  if (name.length > 64) throw new ValidationError('name', name, 'must be at most 64 characters');
  if (/["\x00-\x1f\x7f]/.test(name)) throw new ValidationError('name', name, 'must not contain double quotes or control characters');
  if (db.prepare('SELECT id FROM storage_dirs WHERE name = ? AND id != ?').get(name, exceptId)) throw conflict(`There is already a storage directory called "${name}".`);
  return name;
}

function checkPurposes(raw: unknown): StorageDirPurpose[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new ValidationError('purposes', raw, 'choose at least one thing for it to hold');
  const unknown = raw.find((p) => !PURPOSES.includes(p));
  if (unknown !== undefined) throw new ValidationError('purposes', unknown, 'must be templates, isos or vmDisks');
  return [...new Set(raw as StorageDirPurpose[])].sort();
}

/** What is new goes to the default folder, so every purpose somebody has a folder for has one marked. */
function settleDefaults(db: Database, wanted: SetDefault | undefined, id: string | null): void {
  const dirs = (db.prepare('SELECT * FROM storage_dirs ORDER BY created_at ASC').all() as StorageDirRow[]).map((row) => ({ row, dir: rowToDir(row) }));
  for (const purpose of PURPOSES) {
    const column = DEFAULT_COLUMN[purpose];
    const able = dirs.filter(({ dir }) => dir.purposes.includes(purpose));
    const chosen = (wanted?.[purpose] === true ? able.find(({ dir }) => dir.id === id) : undefined)
      ?? able.find(({ row }) => row[column] === 1)
      ?? able[0];
    db.prepare(`UPDATE storage_dirs SET ${column} = (id = ?)`).run(chosen?.dir.id ?? '');
  }
}

const withLinksFollowed = (p: string): Promise<string> => fs.realpath(p).catch(() => path.normalize(p));

async function takenPaths(): Promise<Parameters<typeof whyNotAStorageFolder>[1]> {
  const own: Array<[string, string]> = [
    [config.cloudInitDir, 'its cloud-init files'],
    [config.backupRoot, 'its backups'],
    [path.join(config.storageRoot, '.uploads'), 'uploads on their way in'],
    [path.dirname(config.tlsCertPath), 'its certificate'],
    // update.sh runs npm there, which changes and deletes files.
    [config.repoDir, 'its own program'],
  ];
  return {
    registered: await Promise.all((await listDirs()).map(async (dir) => ({ name: dir.name, path: await withLinksFollowed(dir.path) }))),
    own: await Promise.all(own.map(async ([p, holds]) => ({ path: await withLinksFollowed(p), holds }))),
  };
}

/**
 * Refuses one whose files are another's too, by a link or a second mount further down than its own
 * path shows: each would list, count and delete what the other holds.
 */
async function refuseSharedFolders(dir: StorageDir, purposes: readonly StorageDirPurpose[]): Promise<void> {
  const taken = new Map<string, string>();
  for (const other of (await listDirs()).filter(({ id }) => id !== dir.id)) {
    for (const purpose of other.purposes) taken.set(await identityOf(getSubfolder(other, purpose)), other.name);
  }
  for (const purpose of purposes) {
    const other = taken.get(await identityOf(getSubfolder(dir, purpose)));
    if (other) throw new ValidationError('path', dir.path, `is not a folder of its own: its ${SUBFOLDERS[purpose]} folder is the one "${other}" uses, by a link or a second mount`);
  }
}

/**
 * Registers a folder that is there already: mounting a SAN or NAS on the host is the operator's
 * job. Returned with it is anything that would stop a VM using it, to be put right before the
 * first one fails to start.
 */
export async function createDir(input: CreateDirInput): Promise<{ dir: StorageDir; warnings: string[] }> {
  const db = getDb();
  const name = checkName(db, input.name);
  const purposes = checkPurposes(input.purposes);
  const given = input.path.trim();
  if (!path.isAbsolute(given)) throw new ValidationError('path', given, 'must start with a slash');
  const absPath = path.resolve(given);

  // By its given name first, as the service can't even look at some of what this refuses.
  const taken = await takenPaths();
  const refuse = (p: string) => {
    const why = whyNotAStorageFolder(p, taken);
    if (why) throw new ValidationError('path', absPath, why);
  };
  refuse(absPath);
  const health = await folderHealth({ label: absPath, path: absPath });
  if (health.state === 'missing') throw new ValidationError('path', absPath, 'does not exist on the host. Make the folder, or mount its volume, first');
  if (health.words) throw conflict(health.words);
  refuse(await fs.realpath(absPath));
  if (!(await fs.stat(absPath)).isDirectory()) throw new ValidationError('path', absPath, 'is not a folder');

  const id = randomUUID();
  const dir: StorageDir = {
    id, name, path: absPath, purposes, isDefaultTemplates: false, isDefaultIsos: false, isDefaultVmDisks: false, createdAt: '',
  };
  // Before the record of it, so that a folder nothing can be written to is never registered.
  try {
    for (const purpose of purposes) await prepareSubfolder(dir, purpose);
  } catch (err) {
    if (!['EACCES', 'EPERM'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
    throw new ValidationError('path', absPath, `VirtPilot can't write to it. On the host, run: sudo chgrp virtpilot ${quoted(absPath)} && sudo chmod g+rwx ${quoted(absPath)}`);
  }
  await refuseSharedFolders(dir, purposes);
  const disks = purposes.includes('vmDisks') ? await disksIn(dir) : [];

  db.transaction(() => {
    checkName(db, name);
    db.prepare(`
      INSERT INTO storage_dirs (id, name, path, purposes, is_default_templates, is_default_isos, is_default_vm_disks, created_at)
      VALUES (?, ?, ?, ?, 0, 0, 0, ?)
    `).run(id, name, absPath, JSON.stringify(purposes), Date.now());
    adopt(db, dir, disks);
    settleDefaults(db, input.setDefault, id);
  })();

  return { dir: (await getDir(id))!, warnings: await accessWarnings(dir).catch(() => []) };
}

interface UpdateDirInput {
  name?: string;
  purposes?: StorageDirPurpose[];
  setDefault?: SetDefault;
  /** Its files are on the disk underneath now, so stop waiting for the volume that used to be mounted here. */
  withoutMount?: boolean;
}

const some = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

export async function updateDir(id: string, input: UpdateDirInput): Promise<StorageDir> {
  const existing = await getDir(id);
  if (!existing) throw notFound('There is no such storage directory.');
  const db = getDb();

  const purposes = input.purposes === undefined ? existing.purposes : checkPurposes(input.purposes);
  if (input.withoutMount === true) {
    for (const p of [existing.path, ...purposes.map((purpose) => getSubfolder(existing, purpose))]) useWithoutMount(p);
  }
  const added = purposes.filter((purpose) => !existing.purposes.includes(purpose));
  for (const purpose of added) await prepareSubfolder(existing, purpose);
  await refuseSharedFolders(existing, added);
  const disks = added.includes('vmDisks') ? await disksIn(existing) : [];

  db.transaction(() => {
    if (input.name !== undefined) db.prepare('UPDATE storage_dirs SET name = ? WHERE id = ?').run(checkName(db, input.name, id), id);
    // Its disks would vanish from every list. Templates and ISOs left behind are only out of sight until it holds them again.
    if (!purposes.includes('vmDisks')) refuseIfHoldsDisks(db, existing);
    db.prepare('UPDATE storage_dirs SET purposes = ? WHERE id = ?').run(JSON.stringify(purposes), id);
    adopt(db, existing, disks);
    settleDefaults(db, input.setDefault, id);
  })();
  return (await getDir(id))!;
}

function refuseIfHoldsDisks(db: Database, dir: StorageDir): void {
  const { c } = db.prepare('SELECT COUNT(*) as c FROM vm_disk_locations WHERE storage_dir_id = ?').get(dir.id) as { c: number };
  if (c > 0) throw conflict(`"${dir.name}" still holds ${some(c, 'VM disk', 'VM disks')}. Move or delete ${c === 1 ? 'it' : 'them'} first.`);
}

/**
 * Takes a folder off the list. Nothing in it is deleted, so one that has gone for good can still be
 * taken off. With `keepFiles` it may hold templates and ISOs: on a share they are other hosts' as well.
 */
export async function deleteDir(id: string, { keepFiles = false } = {}): Promise<void> {
  const dir = await getDir(id);
  if (!dir) throw notFound('There is no such storage directory.');
  const db = getDb();
  refuseIfHoldsDisks(db, dir);

  for (const [purpose, is, one, many] of [['templates', isTemplateName, 'template', 'templates'], ['isos', isIsoName, 'ISO', 'ISOs']] as const) {
    if (keepFiles || !dir.purposes.includes(purpose) || await whyUnreadable(dir, purpose)) continue;
    const names = await fs.readdir(getSubfolder(dir, purpose)).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return [] as string[];
      throw err;
    });
    const count = names.filter(is).length;
    if (count > 0) throw conflict(`"${dir.name}" still holds ${some(count, one, many)}. Move or delete ${count === 1 ? 'it' : 'them'} first.`);
  }

  db.transaction(() => {
    refuseIfHoldsDisks(db, dir);
    db.prepare('DELETE FROM storage_dirs WHERE id = ?').run(id);
    settleDefaults(db, undefined, null);
  })();
  forgetMounts(dir.path);
  looked.delete(id);
}

/** The files each list shows. Anything else in those folders is left alone. */
export const isTemplateName = (name: string): boolean => !name.startsWith('.') && /\.(?:qcow2|img)$/.test(name);
export const isIsoName = (name: string): boolean => !name.startsWith('.') && name.endsWith('.iso');

export async function getDirUsage(dir: StorageDir): Promise<StorageDirUsage> {
  const { state, words, totalBytes, freeBytes } = await dirHealth(dir);
  const healthy = state === 'ok' || state === 'read-only';
  if (!healthy) return { totalBytes, freeBytes, usedByVirtpilotBytes: 0, healthy, state, error: words ?? undefined, warnings: [] };

  // Cheap usage tally: stat every file inside our managed subdirs. For a
  // single-digit number of templates/ISOs/VMs this is fine; if it ever gets
  // expensive we can cache and refresh on a timer.
  let usedByVirtpilotBytes = 0;
  const tally = async (subdir: string): Promise<void> => {
    const entries = await fs.readdir(subdir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = path.join(subdir, entry.name);
      if (entry.isDirectory()) await tally(full);
      else if (entry.isFile()) usedByVirtpilotBytes += (await fs.stat(full).catch(() => null))?.size ?? 0;
    }
  };
  for (const purpose of dir.purposes) await tally(getSubfolder(dir, purpose));

  // An image can't be tried in a folder nothing can be written to.
  const warnings = words ? [words] : await accessWarnings(dir).catch(() => []);
  return { totalBytes, freeBytes, usedByVirtpilotBytes, healthy, state, warnings };
}

// vm_disk_locations helpers ----------------------------------------------------

export interface DiskLocation {
  vmUuid: string;
  diskFilename: string;
  storageDirId: string;
}

export async function recordDiskLocation(vmUuid: string, diskFilename: string, storageDirId: string): Promise<void> {
  const safeUuid = validateVmUuid(vmUuid);
  const safeFilename = validateFilename(diskFilename);
  const db = getDb();
  db.prepare(`
    INSERT OR REPLACE INTO vm_disk_locations (vm_uuid, disk_filename, storage_dir_id)
    VALUES (?, ?, ?)
  `).run(safeUuid, safeFilename, storageDirId);
}

export async function listDiskLocationsForVm(vmUuid: string): Promise<DiskLocation[]> {
  const safeUuid = validateVmUuid(vmUuid);
  const db = getDb();
  const rows = db.prepare(`
    SELECT vm_uuid, disk_filename, storage_dir_id FROM vm_disk_locations WHERE vm_uuid = ?
  `).all(safeUuid) as { vm_uuid: string; disk_filename: string; storage_dir_id: string }[];
  return rows.map((r) => ({ vmUuid: r.vm_uuid, diskFilename: r.disk_filename, storageDirId: r.storage_dir_id }));
}

export async function deleteDiskLocation(vmUuid: string, diskFilename: string): Promise<void> {
  const safeUuid = validateVmUuid(vmUuid);
  const safeFilename = validateFilename(diskFilename);
  const db = getDb();
  db.prepare('DELETE FROM vm_disk_locations WHERE vm_uuid = ? AND disk_filename = ?').run(safeUuid, safeFilename);
}

export async function listAllDiskLocations(): Promise<DiskLocation[]> {
  const db = getDb();
  const rows = db.prepare('SELECT vm_uuid, disk_filename, storage_dir_id FROM vm_disk_locations').all() as
    { vm_uuid: string; disk_filename: string; storage_dir_id: string }[];
  return rows.map((r) => ({ vmUuid: r.vm_uuid, diskFilename: r.disk_filename, storageDirId: r.storage_dir_id }));
}
