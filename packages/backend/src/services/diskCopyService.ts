// Copies a VM's disks without stalling its guest. A backup and a clone both need
// that, and both need the same of it: every disk as it was at one moment, and
// how far that can be trusted.
//
// Four ways, best first. Each is only tried when the one before can't be used,
// and `notes` says why, for whoever wonders about a crash-consistent backup.
//
//   1. libvirt-backup    QEMU copies what is about to be overwritten, itself. The
//                        guest is held still for the milliseconds it takes to
//                        start. The only way to copy just what has changed.
//   2. snapshot-convert  The VM writes to a layer on the side while what is under
//                        it is copied. The layer is merged back afterwards.
//   3. direct-convert    The disk is copied while it is being written to.
//   4. offline-convert   The VM is off, so nothing moves.
//
// A copy that would fill the disk it goes to is refused before it starts, and one
// that ran out of room all the same isn't tried another way: see copyRoom.
//
// The guest is never kept still for as long as a copy takes: up to an hour on a
// large disk, long enough to trip its watchdogs and stall all that runs on it.
// Whoever calls this holds the VM (see vmHold).

import fs from 'fs/promises';
import path from 'path';
import { assertRoom } from '../lib/diskRoom.js';
import { failureOf } from '../lib/httpError.js';
import { validateDiskTarget, validateVmUuid } from '../lib/validate.js';
import { assertCopiesFit } from './copyRoom.js';
import { ALL_DAY, needVm } from './domain.js';
import { whileQuiet } from './guestAgent.js';
import * as libvirtBackup from './libvirtBackupService.js';
import { qemuImg, run } from './safeExec.js';
import { endCopyLayers, startCopyLayers, type StartedLayers } from './snapshotService.js';
import { assertFileReady, sharesDiskWithVms } from './storageDirService.js';
import { openToQemu, takeBack } from './storageHealth.js';
import { makeImage } from './storageService.js';
import type { TraceEntry } from './traceService.js';

export type CopyMethod = 'libvirt-backup' | 'snapshot-convert' | 'direct-convert' | 'offline-convert';

export interface DiskCopySpec {
  /** libvirt's name for the disk, such as `vda`. */
  target: string;
  /** The image the VM reads and writes now. */
  sourcePath: string;
  /** What kind of image that is: `qcow2`, `raw`. */
  format: string;
  /** Where the copy goes. It is always qcow2. */
  destPath: string;
  /**
   * The copy this one only holds the changes to, as it is written in the image: relative, so that
   * all of a VM's backups can be moved together.
   */
  backing?: string;
}

export interface DiskCopyOptions {
  vmUuid: string;
  /** QEMU has the disks open. */
  live: boolean;
  disks: DiskCopySpec[];
  /** Everything else the VM has: libvirt takes a disk nobody mentions to be one it should copy. */
  excludeTargets: string[];
  /** Not for a copy of what has changed. */
  compress?: boolean;
  /** Leave this checkpoint behind, for a later copy of only what has changed since. */
  createCheckpoint?: string;
  /** Copy only what has changed since this checkpoint. */
  incrementalFrom?: string;
  /** What the layers of the second way are called after. */
  label: string;
  trace?: TraceEntry[];
}

export interface DiskCopyResult {
  method: CopyMethod;
  /** The guest had written everything out, or was off: nothing will need repairing. */
  consistent: boolean;
  checkpointCreated: boolean;
  compressed: boolean;
  notes: string[];
}

// Measured on a 1 GB image: 5 s, against 80 s for zlib on its one thread, and slightly smaller.
const COMPRESSED = ['-c', '-o', 'compression_type=zstd', '-W', '-m', '16'];

/** Makes one complete image of another and all it is layered on. */
async function convert(source: { file: string; format: string }, dest: string, opts: { compress?: boolean; inUse?: boolean; trace?: TraceEntry[] }): Promise<void> {
  const args = ['convert', ...(opts.inUse ? ['-U'] : []), ...(opts.compress ? COMPRESSED : []), '-f', source.format, '-O', 'qcow2', source.file, dest];
  await makeImage(dest, () => qemuImg(args, { timeout: ALL_DAY, trace: opts.trace }));
}

const outOfRoom = (err: unknown): boolean => failureOf(err).status === 507;

/**
 * libvirt writes what it copies as it is. Compressing that takes a second pass, and for a while the
 * room for both. Without that it stays as it is, which is a good backup too. Says whether it was done.
 */
async function compressInPlace(file: string, trace?: TraceEntry[]): Promise<boolean> {
  const smaller = `${file}.compressing`;
  try {
    await assertRoom(path.dirname(file), (await fs.stat(file)).size);
    await convert({ file, format: 'qcow2' }, smaller, { compress: true, trace });
  } catch (err) {
    if (outOfRoom(err)) return false;
    throw err;
  }
  await fs.rename(smaller, file);
  return true;
}

/** Refuses a copy there is no room for. Here, as nothing has been frozen, layered or written yet. */
async function assertItFits(opts: DiskCopyOptions, compress: boolean): Promise<void> {
  const folder = path.dirname(opts.disks[0].destPath);
  if (opts.incrementalFrom) {
    const changed = await libvirtBackup.changedSince(opts.vmUuid, opts.incrementalFrom, opts.disks.map(({ target }) => target));
    return assertRoom(folder, changed);
  }
  // How small it gets nobody knows. Where no VM has its disks, running out of room stops nothing but the copy.
  if (compress && !opts.live && !await sharesDiskWithVms(folder)) return undefined;
  return assertCopiesFit(opts.disks.map(({ sourcePath, format, destPath }) => ({ file: sourcePath, format, dest: destPath })));
}

/**
 * The empty image libvirt will write into. Made here, as one it makes itself is root's alone once
 * the job is done, and nothing could ever read that backup again.
 */
async function makeTarget({ sourcePath, format, destPath, backing }: DiskCopySpec, trace?: TraceEntry[]): Promise<void> {
  await fs.rm(destPath, { force: true });
  const info = JSON.parse(await qemuImg(['info', '-U', '-f', format, '--output=json', sourcePath], { timeout: 60_000 })) as { 'virtual-size': number };
  // A size of its own even on top of another: the disk may have been grown since that one.
  await run('qemu-img', ['create', '-f', 'qcow2', ...(backing ? ['-F', 'qcow2', '-b', backing] : []), destPath, String(info['virtual-size'])],
    { timeout: 120_000, trace, cwd: path.dirname(destPath) });
  await openToQemu(destPath);
}

const NO_AGENT = 'The guest agent did not answer, so the copy is crash-consistent: as if the power had been cut at that moment.';

async function byLibvirt(uuid: string, opts: DiskCopyOptions, compress: boolean, notes: string[]): Promise<DiskCopyResult> {
  for (const disk of opts.disks) await makeTarget(disk, opts.trace);
  const { quiet } = await whileQuiet(uuid, () => libvirtBackup.beginPushBackup({
    vmUuid: uuid,
    disks: opts.disks.map(({ target, destPath }) => ({ target, destPath })),
    excludeTargets: opts.excludeTargets,
    incrementalFrom: opts.incrementalFrom,
    createCheckpoint: opts.createCheckpoint,
    reuseExternal: true,
    trace: opts.trace,
  }));
  await libvirtBackup.waitForBackupJob(uuid);
  for (const { destPath } of opts.disks) await takeBack(destPath);
  let compressed = compress;
  if (compress) for (const { destPath } of opts.disks) compressed = await compressInPlace(destPath, opts.trace) && compressed;
  if (compress && !compressed) notes.push('It is not compressed, as there was no room for the compressed copy beside the first one.');
  if (!quiet) notes.push(NO_AGENT);

  // Asked rather than assumed: every later backup trusts that it is there to build on.
  const checkpointCreated = !!opts.createCheckpoint && await libvirtBackup.checkpointExists(uuid, opts.createCheckpoint).catch(() => false);
  if (opts.createCheckpoint && !checkpointCreated) notes.push('libvirt kept no checkpoint of this backup, so the next one can\'t be an incremental.');
  return { method: 'libvirt-backup', consistent: quiet, checkpointCreated, compressed, notes };
}

async function besideLayers(uuid: string, layers: StartedLayers, opts: DiskCopyOptions, compress: boolean, notes: string[]): Promise<DiskCopyResult> {
  const moving: string[] = [];
  try {
    for (const disk of opts.disks) {
      const still = layers.disks.find(({ target }) => target === disk.target);
      if (!still) moving.push(disk.target);
      await convert({ file: still?.base ?? disk.sourcePath, format: disk.format }, disk.destPath, { compress, inUse: true, trace: opts.trace });
    }
  } finally {
    const problem = await endCopyLayers(uuid, opts.trace ?? []);
    if (problem) notes.push(`What the VM wrote during the copy could not be merged back into its disks yet. ${problem} It is tried again before the next backup or snapshot, and the VM goes on as it is.`);
  }
  if (moving.length > 0) notes.push(`${moving.join(', ')} can't be snapshotted, and was copied while the guest was writing to it. After a restore it may need a file system check.`);
  if (!layers.quiet) notes.push(NO_AGENT);
  return { method: 'snapshot-convert', consistent: layers.quiet && moving.length === 0, checkpointCreated: false, compressed: compress, notes };
}

export async function copyVmDisks(opts: DiskCopyOptions): Promise<DiskCopyResult> {
  const uuid = validateVmUuid(opts.vmUuid);
  for (const { target } of opts.disks) validateDiskTarget(target);
  if (opts.disks.length === 0) throw new Error('copyVmDisks: no disks to copy');
  const compress = !!opts.compress && !opts.incrementalFrom;
  const notes: string[] = [];
  const startOver = async () => { for (const { destPath } of opts.disks) await fs.rm(destPath, { force: true }); };
  // On a volume that isn't mounted a disk only looks deleted.
  for (const { sourcePath } of opts.disks) await assertFileReady(sourcePath);
  await assertItFits(opts, compress);

  if (!opts.live) {
    if (opts.incrementalFrom) throw new Error('only a running VM can say what has changed');
    for (const disk of opts.disks) await convert({ file: disk.sourcePath, format: disk.format }, disk.destPath, { compress, trace: opts.trace });
    // What the guest had yet to write out is in the memory it was stopped with, and no copy has that.
    const { memorySaved = false } = await needVm(uuid);
    if (memorySaved) notes.push('The VM was stopped with its memory saved, which is not in the copy, so that is crash-consistent: as if the power had been cut at that moment.');
    return { method: 'offline-convert', consistent: !memorySaved, checkpointCreated: false, compressed: compress, notes };
  }

  if (await libvirtBackup.isBackupSupported()) {
    // One that was paused before stays so.
    const ran = (await needVm(uuid)).status === 'running';
    try {
      return await byLibvirt(uuid, opts, compress, notes);
    } catch (err) {
      // Ended first, as what it was writing to goes next.
      const again = await libvirtBackup.canCopyAgain(uuid);
      if (ran) await libvirtBackup.resumeAfterBackup(uuid);
      await startOver();
      // Nothing else can tell what has changed. The caller takes a full backup instead.
      if (opts.incrementalFrom || !again || outOfRoom(err)) throw err;
      notes.push(`libvirt could not back it up (${failureOf(err).error}), so it was copied from under a snapshot.`);
    }
  } else if (opts.incrementalFrom) {
    throw new Error('this host\'s libvirt can\'t copy only what has changed');
  } else {
    notes.push('This host\'s libvirt can\'t back up a running VM, so it was copied from under a snapshot.');
  }

  let layers: StartedLayers;
  try {
    layers = await startCopyLayers(uuid, opts.label, opts.trace ?? []);
  } catch (err) {
    notes.push(`It could not be snapshotted (${failureOf(err).error}), so its disks were copied while the guest was writing to them. After a restore they may need a file system check.`);
    for (const disk of opts.disks) await convert({ file: disk.sourcePath, format: disk.format }, disk.destPath, { compress, inUse: true, trace: opts.trace });
    return { method: 'direct-convert', consistent: false, checkpointCreated: false, compressed: compress, notes };
  }
  return besideLayers(uuid, layers, opts, compress, notes);
}
