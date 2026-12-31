// Thin wrappers over libvirt's push-mode backup API (`virsh backup-begin`) and
// checkpoints (`virsh checkpoint-create`).
//
// Two reasons this exists rather than shelling out to `qemu-img convert`:
//
//  1. qemu takes the point-in-time internally (copy-before-write), so the guest
//     is never stalled for longer than it takes the job to *start*. The old
//     path held the guest's filesystems frozen for the entire copy — minutes to
//     an hour on a large disk.
//  2. A checkpoint records a persistent qcow2 dirty bitmap, which is what makes
//     a later "only the clusters that changed since <checkpoint>" backup — an
//     incremental — possible at all.
//
// Everything here needs `<backup supported='yes'/>` in `virsh domcapabilities`
// (libvirt >= 6.0 with a qemu that has blockdev-backup, i.e. anything on
// Ubuntu 22.04+). Callers must treat that as optional and fall back.

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import { conflict, ifClosed } from '../lib/httpError.js';
import { validateVmUuid, validateSnapshotName, validateDiskTarget, escapeXml } from '../lib/validate.js';
import { mayBeThere, onImage } from './diskChain.js';
import { ALL_DAY, findVm, isNoSuchVm } from './domain.js';
import { virsh } from './safeExec.js';
import { assertFileReady } from './storageDirService.js';
import type { TraceEntry } from './traceService.js';

// Checkpoint names are derived from the backup id so the mapping is recoverable
// from `virsh checkpoint-list` alone, without consulting a manifest.
const CHECKPOINT_PREFIX = 'vpbk-';

/** `20260504T131415Z-abc123` -> `vpbk-20260504T131415Z-abc123` (a valid libvirt checkpoint name). */
export function checkpointNameFor(backupId: string): string {
  return validateSnapshotName(`${CHECKPOINT_PREFIX}${backupId}`);
}

export function isVirtpilotCheckpoint(name: string): boolean {
  return name.startsWith(CHECKPOINT_PREFIX);
}

// ─── Capability probe ─────────────────────────────────────────────────────────

// A *positive* answer is cached for the process lifetime — support cannot be
// withdrawn from under a running libvirtd, and every backup asks.
//
// A negative one is only cached briefly. It can genuinely change without
// restarting VirtPilot: `apt upgrade qemu-kvm` followed by a libvirtd restart
// flips it. Caching that forever meant one unlucky probe silently disabled
// incremental backups *and* the fast push-mode copy path until somebody
// happened to restart the service, while the recorded reason kept insisting the
// host could not do it.
let backupSupportedCache: boolean | null = null;
// Timestamp of the last answer that was not a definite yes, whether it came
// back negative or the probe itself failed. Both back off for the same window:
// isBackupSupported is consulted on every backups-page poll as well as on every
// backup, so retrying immediately would fork `virsh` continuously for as long
// as libvirtd stayed unhappy.
let lastNegativeAt = 0;
const NEGATIVE_PROBE_TTL_MS = 5 * 60_000;

export async function isBackupSupported(): Promise<boolean> {
  if (backupSupportedCache === true) return true;
  if (lastNegativeAt !== 0 && Date.now() - lastNegativeAt < NEGATIVE_PROBE_TTL_MS) return false;
  try {
    const caps = await virsh(['domcapabilities'], { timeout: 15_000 });
    backupSupportedCache = /<backup\s+supported=['"]yes['"]\s*\/>/.test(caps);
    if (!backupSupportedCache) lastNegativeAt = Date.now();
  } catch {
    // A probe failure must not be cached as a hard "no" — libvirtd may simply
    // have been restarting. Report unsupported for this call and retry after
    // the backoff, leaving the cached answer itself untouched.
    lastNegativeAt = Date.now();
    return false;
  }
  return backupSupportedCache;
}

/** Test seam — forget the cached capability answer. */
export function resetBackupSupportCache(): void {
  backupSupportedCache = null;
  lastNegativeAt = 0;
}

// ─── Checkpoints ──────────────────────────────────────────────────────────────

/** Throws if libvirt can't say: "none" lets a restore go on over checkpoints that then keep the VM from starting. */
export async function listCheckpointNames(vmUuid: string): Promise<string[]> {
  const uuid = validateVmUuid(vmUuid);
  try {
    const out = await virsh(['checkpoint-list', uuid, '--name'], { timeout: 20_000 });
    return out.split('\n').map((l) => l.trim()).filter(Boolean);
  } catch (err) {
    // A VM that has been deleted, and a virsh from before there were any.
    if (isNoSuchVm(err) || /unknown command/i.test(String((err as { stderr?: unknown })?.stderr ?? ''))) return [];
    throw err;
  }
}

export async function checkpointExists(vmUuid: string, name: string): Promise<boolean> {
  const names = await listCheckpointNames(vmUuid);
  return names.includes(name);
}

/**
 * Deletes a checkpoint of a running VM. What it kept track of goes to the one before it, so the
 * incrementals either side of it stay good. One whose bitmap is gone, after a power cut or with the
 * image it was in, is no more than a record.
 */
export async function deleteCheckpoint(vmUuid: string, name: string, trace?: TraceEntry[]): Promise<void> {
  const args = ['checkpoint-delete', validateVmUuid(vmUuid), validateSnapshotName(name)];
  await virsh(args, { timeout: 60_000, trace }).catch(async (err: unknown) => {
    if (!/bitmap '.*' not found/i.test(String((err as { stderr?: unknown })?.stderr ?? ''))) throw err;
    await virsh([...args, '--metadata'], { timeout: 30_000, trace });
  });
}

/**
 * About how much some of a VM's disks have changed by since a checkpoint, in bytes, from what
 * `virsh checkpoint-dumpxml --size` says of it.
 */
export function bytesChanged(checkpointXml: string, targets: readonly string[]): number {
  let bytes = 0;
  for (const [, attributes] of checkpointXml.matchAll(/<disk\b([^>]*)>/g)) {
    const of = (name: string) => attributes.match(new RegExp(`\\b${name}=['"]([^'"]*)['"]`))?.[1];
    if (targets.includes(of('name') ?? '')) bytes += Number(of('size')) || 0;
  }
  return bytes;
}

/** The size of an incremental, before it is made. 0 if libvirt can't say: then it is for the backup to find out. */
export async function changedSince(vmUuid: string, checkpoint: string, targets: readonly string[]): Promise<number> {
  const args = ['checkpoint-dumpxml', validateVmUuid(vmUuid), validateSnapshotName(checkpoint), '--size', '--no-domain'];
  return virsh(args, { timeout: 60_000 }).then((xml) => bytesChanged(xml, targets), () => 0);
}

/** What VirtPilot's backups left in an image to keep track of changes with. */
async function trackersIn(image: string): Promise<string[]> {
  const info = JSON.parse(await onImage(image, ['info', '-f', 'qcow2', '--output=json', image], { timeout: 60_000 })) as { 'format-specific'?: { data?: { bitmaps?: Array<{ name: string }> } } };
  return (info['format-specific']?.data?.bitmaps ?? []).map(({ name }) => name).filter(isVirtpilotCheckpoint);
}

/**
 * Stops keeping track of what a VM that is off changes in its disks, so that its next backup is a
 * full one. For what QEMU or libvirt won't do while they are tracked, and for what puts something
 * else in an image behind their back. Found in the images themselves, as a power cut leaves them
 * there without a checkpoint. Says whether there was anything to stop. An image that is closed to
 * VirtPilot keeps what is in it, and if that is in the way QEMU says so.
 */
export async function stopTracking(vmUuid: string, images: Iterable<string>): Promise<boolean> {
  const names = (await listCheckpointNames(vmUuid)).filter(isVirtpilotCheckpoint);
  for (const name of names) await virsh(['checkpoint-delete', vmUuid, name, '--metadata'], { timeout: 30_000 });
  let found = names.length > 0;
  for (const image of new Set(images)) {
    await assertFileReady(image);
    if (!await mayBeThere(image)) continue;
    for (const name of await trackersIn(image).catch(ifClosed([]))) {
      await onImage(image, ['bitmap', '--remove', '-f', 'qcow2', image, name], { timeout: 60_000 }).catch(ifClosed(''));
      found = true;
    }
  }
  return found;
}

// ─── Push-mode backup ─────────────────────────────────────────────────────────

export interface PushBackupDisk {
  /** libvirt disk target, e.g. `vda` */
  target: string;
  /** Absolute path qemu should write the backup image to */
  destPath: string;
}

export interface PushBackupOptions {
  vmUuid: string;
  /** Disks to copy. Every other disk on the domain is explicitly excluded. */
  disks: PushBackupDisk[];
  /** Targets present on the domain but not being backed up (cdroms, etc). */
  excludeTargets: string[];
  /** Parent checkpoint name — set to make this an incremental backup. */
  incrementalFrom?: string;
  /** Checkpoint to create atomically with the backup, for future incrementals. */
  createCheckpoint?: string;
  /**
   * Write into target files the caller has already created, instead of letting
   * libvirt create them.
   *
   * This matters more than it looks. A file libvirt creates itself has no
   * previous owner to remember, so when the job releases it the security
   * manager labels it `root:root 0600` — leaving the finished backup unreadable
   * by both the service account and the `libvirt-qemu` user every later
   * `qemu-img` call runs as. Incrementals and restores then fail with
   * "Permission denied" on a backup that reported success.
   */
  reuseExternal?: boolean;
  trace?: TraceEntry[];
}

function diskBackupXml(disks: PushBackupDisk[], excludeTargets: string[]): string {
  const included = disks.map(
    (d) =>
      `    <disk name='${escapeXml(validateDiskTarget(d.target))}' backup='yes' type='file'>\n` +
      `      <driver type='qcow2'/>\n` +
      `      <target file='${escapeXml(d.destPath)}'/>\n` +
      `    </disk>`,
  );
  // Unlisted disks would default to participating, and a read-only cdrom makes
  // the whole job fail — so every non-backed-up target is named explicitly.
  const excluded = excludeTargets.map(
    (t) => `    <disk name='${escapeXml(validateDiskTarget(t))}' backup='no'/>`,
  );
  return [...included, ...excluded].join('\n');
}

function checkpointXml(name: string, disks: PushBackupDisk[], excludeTargets: string[]): string {
  const included = disks.map(
    (d) => `    <disk name='${escapeXml(validateDiskTarget(d.target))}' checkpoint='bitmap'/>`,
  );
  const excluded = excludeTargets.map(
    (t) => `    <disk name='${escapeXml(validateDiskTarget(t))}' checkpoint='no'/>`,
  );
  return `<domaincheckpoint>
  <name>${escapeXml(validateSnapshotName(name))}</name>
  <disks>
${[...included, ...excluded].join('\n')}
  </disks>
</domaincheckpoint>`;
}

async function writeTempXml(content: string, label: string): Promise<string> {
  const file = path.join(os.tmpdir(), `virtpilot-${label}-${randomUUID()}.xml`);
  // 0600: the XML carries no secrets today, but it does carry absolute storage
  // paths, and /tmp is world-readable.
  await fs.writeFile(file, content, { encoding: 'utf8', mode: 0o600 });
  return file;
}

/** One line of `virsh domjobinfo`, such as "Job type:  Completed". */
const jobField = (out: string, field: string): string => out.split('\n').find((l) => l.trim().startsWith(`${field}:`))?.split(':').slice(1).join(':').trim() ?? '';

/** Whether a VM has a job running, from what `virsh domjobinfo` says of it. */
export const hasJob = (out: string): boolean => !['', 'none'].includes(jobField(out, 'Job type').toLowerCase());

/**
 * How a backup job ended, from `virsh domjobinfo --completed`: null if all of it was copied, or what
 * is wrong. Its files were there before it began, so nothing else can tell. One cancelled half way
 * looks like a good backup otherwise.
 */
export function whyNotCopied(completed: string): string | null {
  const [operation, type] = [jobField(completed, 'Operation'), jobField(completed, 'Job type')];
  if (operation === 'Backup' && type === 'Completed') return null;
  if (operation === 'Backup' && type === 'Cancelled') return 'The backup job was cancelled before it was done.';
  if (operation === 'Backup' && type === 'Failed') {
    const why = jobField(completed, 'Error message');
    return `The backup job failed${why ? `: ${why}` : ', and libvirt did not say why'}.`;
  }
  return 'libvirt can no longer say whether the backup job got to its end.';
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Starts a push-mode backup and returns as soon as the block job is *running* —
 * not when it has finished. That is the whole point: the caller can thaw the
 * guest immediately, so the freeze window is the job's start latency rather
 * than the duration of the copy. Pair every call with `waitForBackupJob`.
 */
export async function beginPushBackup(opts: PushBackupOptions): Promise<void> {
  const uuid = validateVmUuid(opts.vmUuid);
  if (opts.disks.length === 0) throw new Error('beginPushBackup: no disks to back up');

  const incremental = opts.incrementalFrom
    ? `  <incremental>${escapeXml(validateSnapshotName(opts.incrementalFrom))}</incremental>\n`
    : '';
  const backupXml = `<domainbackup mode='push'>
${incremental}  <disks>
${diskBackupXml(opts.disks, opts.excludeTargets)}
  </disks>
</domainbackup>`;

  const backupFile = await writeTempXml(backupXml, 'backup');
  const chkFile = opts.createCheckpoint
    ? await writeTempXml(checkpointXml(opts.createCheckpoint, opts.disks, opts.excludeTargets), 'checkpoint')
    : null;

  try {
    const args = ['backup-begin', uuid, '--backupxml', backupFile];
    if (chkFile) args.push('--checkpointxml', chkFile);
    if (opts.reuseExternal) args.push('--reuse-external');
    await virsh(args, { timeout: 120_000, trace: opts.trace });
  } finally {
    await fs.unlink(backupFile).catch(() => {});
    if (chkFile) await fs.unlink(chkFile).catch(() => {});
  }
}

/** Ends a VM's job and waits until it has, as what it was writing to is deleted next. */
async function endJob(vmUuid: string): Promise<void> {
  await virsh(['domjobabort', vmUuid], { timeout: 30_000 }).catch(() => {});
  for (let i = 0; i < 10; i++) {
    const out = await virsh(['domjobinfo', vmUuid], { timeout: 20_000 }).catch(() => '');
    if (!hasJob(out)) return;
    await sleep(1_000);
  }
}

/** Waits for a backup job, and throws unless every byte was copied. */
export async function waitForBackupJob(vmUuid: string): Promise<void> {
  const deadline = Date.now() + ALL_DAY;
  // A small disk is done in seconds, and one that takes an hour needn't be asked about every second.
  let pause = 1_000;
  let silences = 0;
  for (;;) {
    const out = await virsh(['domjobinfo', vmUuid], { timeout: 20_000 }).catch(async (err: unknown) => {
      const vm = await findVm(vmUuid).catch(() => undefined);
      if (vm === null || vm?.status === 'stopped') throw conflict('The VM was shut down while its disks were being copied, so the copy was thrown away.', err);
      // libvirt restarts for an update, and the job goes on without it.
      if (++silences < 20) return null;
      throw err;
    });
    if (out !== null) {
      silences = 0;
      if (!hasJob(out)) break;
    }
    if (Date.now() > deadline) {
      await endJob(vmUuid);
      throw conflict('The backup job was not done after a day, so it was stopped.');
    }
    await sleep(pause);
    pause = Math.min(pause * 2, 15_000);
  }
  // Kept, so that somebody at a terminal can still ask as well.
  const problem = whyNotCopied(await virsh(['domjobinfo', vmUuid, '--completed', '--keep-completed', '--anystats'], { timeout: 20_000 }));
  if (problem) throw new Error(problem);
}

/**
 * Sets a VM going again that a failed backup paused. What the guest is about to overwrite is copied to
 * the backup first, and if there is no room for it there, QEMU takes the VM's own disk to be full
 * (measured on 8.2). It does so a moment after the job has ended, so this looks more than once.
 */
export async function resumeAfterBackup(vmUuid: string): Promise<void> {
  for (let looks = 0; looks < 4; looks++) {
    if (looks > 0) await sleep(500);
    const state = await virsh(['domstate', vmUuid, '--reason'], { timeout: 20_000 }).catch(() => '');
    if (/^paused \(I\/O error\)/i.test(state.trim())) await virsh(['resume', vmUuid], { timeout: 30_000 }).catch(() => {});
  }
}

/** After a job that failed: whether the VM is still there to be copied another way. Ends what is left of the job first. */
export async function canCopyAgain(vmUuid: string): Promise<boolean> {
  await endJob(vmUuid);
  const out = await virsh(['domjobinfo', vmUuid], { timeout: 20_000 }).catch(() => null);
  return out !== null && !hasJob(out);
}
