import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { config, VERSION } from '../config.js';
import { isImage } from '../lib/domainDisks.js';
import { conflict, failureForLog, failureOf, HttpError, notFound } from '../lib/httpError.js';
import { makeFolder } from '../lib/makeFolder.js';
import { arrivingName } from '../lib/moveFile.js';
import { plainDashes } from '../lib/plainDashes.js';
import { replaceFile } from '../lib/jsonFile.js';
import { layerTarget } from '../lib/snapshotChain.js';
import { validateVmUuid } from '../lib/validate.js';
import { assertCopiesFit } from './copyRoom.js';
import { copyVmDisks, type CopyMethod, type DiskCopyOptions, type DiskCopyResult, type DiskCopySpec } from './diskCopyService.js';
import { assertCanWriteBeside, fileExists, openDisks } from './diskChain.js';
import { ALL_DAY, dropSavedMemory, findVm, getVmXml, isLive, listDomains, needVm, readDefinitions, type VmBasics } from './domain.js';
import { assertNothingBuiltOn, forgetCachedChain, mergeEverything, settleLayers } from './imageLayers.js';
import * as libvirtBackup from './libvirtBackupService.js';
import { appendLog } from './logService.js';
import { qemuImg } from './safeExec.js';
import { namesOf, readSnapshots } from './snapshotRecords.js';
import { assertFileReady } from './storageDirService.js';
import { assertFolderReady, backupFolder, canRead, diskModes, folderHealth, openToQemu, openWayTo } from './storageHealth.js';
import { makeImage } from './storageService.js';
import type { TraceEntry } from './traceService.js';
import { getUserSettings } from './userSettingsService.js';
import { copyNvram, nvramOf } from './nvram.js';
import { copyNames, planCopy } from './vmDisks.js';
import { HOLD_DISKS, HOLD_EVERYTHING, HOLD_FROM_CHANGE, whileHolding } from './vmHold.js';
import { getVmMeta, opened, sealed, type VmMeta } from './vmMetaService.js';
import { parseInterfacesFromXml } from './vmService.js';

// ─── Types ────────────────────────────────────────────────────────────────────

export type BackupTrigger = 'manual' | 'scheduled';
export type BackupConsistency = 'app-consistent' | 'offline' | 'crash-consistent';
export type BackupKind = 'full' | 'incremental';
/** What the caller asked for; `auto` lets the schedule's policy decide. */
export type BackupKindRequest = BackupKind | 'auto';

function deriveConsistency(vmStateAtBackup: string, consistent: boolean): BackupConsistency {
  if (vmStateAtBackup === 'stopped') return 'offline';
  return consistent ? 'app-consistent' : 'crash-consistent';
}
export type BackupFrequency = 'hourly' | 'daily' | 'weekly' | 'monthly';

export interface BackupDiskEntry {
  target: string;
  filename: string;
  format: 'qcow2';
  sizeBytes: number;
  originalPath: string;
  /**
   * Relative backing-file path recorded inside the qcow2 for incrementals
   * (`../<parentBackupId>/<filename>`). Absent on full backups.
   */
  backingFilename?: string;
}

export interface BackupManifest {
  id: string;
  vmUuid: string;
  /** Friendly name at backup time — informational only, can become stale */
  vmName: string;
  createdAt: string;
  virtpilotVersion: string;
  triggerType: BackupTrigger;
  scheduleFrequency?: BackupFrequency;
  /** Absent on manifests written before 2.7 — treat as 'full'. */
  kind?: BackupKind;
  /** The backup this one's changed blocks are layered on top of. */
  parentBackupId?: string;
  /** libvirt checkpoint created with this backup, enabling the next incremental. */
  checkpointName?: string;
  /**
   * The run asked to extend an incremental chain — i.e. it was an explicit
   * incremental request or a schedule running in incremental mode.
   *
   * Recorded so a full backup that never *tried* to chain (the normal case for
   * a full-mode schedule, and for every backup written before 2.9) can be told
   * apart from one that tried and could not. Absent on older manifests, which
   * are therefore never counted as degraded.
   */
  chainRequested?: boolean;
  method?: CopyMethod;
  compressed?: boolean;
  /** Operator-facing explanations of any fallback taken while copying. */
  notes?: string[];
  consistent: boolean;
  /** The VM's status, or 'saved' if it was stopped with its memory saved. */
  vmStateAtBackup: string;
  hostname: string;
  vmConfig: {
    cpus: number;
    memoryMb: number;
  };
  disks: BackupDiskEntry[];
  /**
   * The file with a copy of the VM's UEFI variables. In them is how the firmware finds the guest's boot
   * loader, so without them many a guest installed from an ISO won't boot. Absent before 2.18.0.
   */
  nvram?: string;
  nics: Array<{ model: string; mac: string; source: string }>;
  /**
   * VM metadata as of the backup, used to rebuild cloud-init when restoring
   * into a new VM. The guest password inside is encrypted at rest — manifests
   * written before 2.7 hold it in plain text and are read transparently.
   */
  vmMeta: unknown;
  libvirtXml: string;
  retentionDays: number;
}

export interface BackupEntry {
  id: string;
  vmUuid: string;
  vmName: string;
  createdAt: string;
  sizeBytes: number;
  consistency: BackupConsistency;
  triggerType: BackupTrigger;
  scheduleFrequency?: BackupFrequency;
  vmStateAtBackup: string;
  retentionDays: number;
  disks: BackupDiskEntry[];
  kind: BackupKind;
  parentBackupId?: string;
  method?: CopyMethod;
  compressed?: boolean;
  notes?: string[];
  /**
   * This backup left a libvirt checkpoint behind, so the next run can chain an
   * incremental onto it. Only ever true for a run taken with incremental
   * backups switched on *and* copied by the libvirt push-mode tier.
   */
  hasCheckpoint: boolean;
  /** This run tried to extend an incremental chain. See `BackupManifest.chainRequested`. */
  chainRequested: boolean;
  /** An ancestor this backup's data depends on is missing — not restorable. */
  chainBroken: boolean;
  /** Another backup layers on top of this one, so it cannot be deleted alone. */
  hasDependents: boolean;
  /** Total on-disk size of this backup plus every ancestor it needs. */
  chainSizeBytes: number;
  /** Result of the last explicit verification, if it has ever been run. */
  lastVerify?: BackupVerifyRecord;
}

/** Outcome of checking one image in a backup's chain. */
export interface BackupVerifyLink {
  backupId: string;
  kind: BackupKind;
  target: string;
  filename: string;
  present: boolean;
  ok: boolean;
  detail?: string;
}

export interface BackupVerifyResult {
  backupId: string;
  ok: boolean;
  checkedAt: string;
  /** Root-most link first, so a reader sees the full backup before its deltas. */
  links: BackupVerifyLink[];
  summary: string;
}

/** Persisted alongside a backup so the UI can show when it was last proved good. */
export interface BackupVerifyRecord {
  checkedAt: string;
  ok: boolean;
  summary: string;
}

export interface BackupVmSummary {
  vmUuid: string;
  /** Last known friendly name — pulled from the most recent manifest, or schedule */
  vmName: string;
  backupCount: number;
  totalSizeBytes: number;
  /**
   * Bytes held by backup directories with no usable manifest. Counted
   * separately so `totalSizeBytes` still means "size of the backups you can
   * actually restore", while the disk the operator has to account for is the
   * sum of the two.
   */
  unusableSizeBytes: number;
  unusableCount: number;
  lastBackupAt: string | null;
  schedule: BackupSchedule | null;
  // false when the VM has been deleted but its backup metadata directory remains.
  // Lets the UI mark orphan rows as detached and offer a "purge metadata" action.
  vmExists: boolean;
  /** With no such VM here: the other host its backups were made on, by name. */
  madeOn?: string;
}

/** How a schedule decides between full and incremental runs. */
export type BackupScheduleMode = 'full' | 'incremental';

export interface BackupSchedule {
  vmUuid: string;
  /** Last known friendly name — for display only */
  vmName: string;
  frequency: BackupFrequency;
  hour: number;
  minute: number;
  dayOfWeek: number;
  dayOfMonth: number;
  retentionDays: number | null;
  enabled: boolean;
  lastRunAt: string | null;
  nextRunAt: string | null;
  /**
   * How the last scheduled run ended. Recorded on the schedule itself rather
   * than left to the activity log, so a silently failing backup is visible
   * where the operator already looks instead of needing journalctl.
   */
  lastRunStatus?: 'success' | 'error';
  lastError?: string;
  /** Absent on schedules written before 2.7 — treat as 'full'. */
  mode?: BackupScheduleMode;
  /**
   * Incremental mode only: take a fresh full backup once the chain reaches this
   * many links. Without it a chain grows forever and one corrupt link costs
   * every backup after it.
   */
  fullEvery?: number;
}

export const DEFAULT_FULL_EVERY = 7;
export const MAX_FULL_EVERY = 60;

// ─── Paths ────────────────────────────────────────────────────────────────────

const backupRoot = () => config.backupRoot;
const vmBackupDir = (vmUuid: string) => path.join(backupRoot(), vmUuid);
const backupDir = (vmUuid: string, id: string) => path.join(vmBackupDir(vmUuid), id);
const schedulesFile = () => path.join(config.storageRoot, 'backup-schedules.json');

function backupId(): string {
  const now = new Date();
  return now.toISOString().replace(/[:\-]/g, '').replace('.', '').slice(0, 15) + 'Z'
    + '-' + crypto.randomBytes(3).toString('hex');
}

/** What `backupId` makes. Nothing else is a backup, in a request or in a folder of them. */
export const isBackupId = (id: unknown): id is string => typeof id === 'string' && /^\d{8}T\d{6}Z-[0-9a-f]{6}$/.test(id);
const isVmFolder = (name: string): boolean => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(name);

// ─── Manifest secret handling ────────────────────────────────────────────────

// The manifest carries the VM's cloud-init credentials so a restore into a new
// VM can regenerate a working seed. Storing that in plain text put the guest
// password in every backup directory; it is encrypted with the same key as
// vm-metadata.json now. decryptSecret passes legacy plaintext through unchanged,
// so manifests written before 2.7 keep working.
export const encodeMetaForManifest = (meta: VmMeta | null): unknown => meta && sealed(meta);

// One of another installation has its key, so the password stays unread.
export const decodeMetaFromManifest = (raw: unknown): VmMeta | null => (raw && typeof raw === 'object' ? opened(raw as VmMeta) : null);

// ─── Concurrency guard ────────────────────────────────────────────────────────

interface BackupInProgressEntry {
  vmName: string;
  startedAt: string;
  triggerType: BackupTrigger;
  /** So that scans can skip its directory until it is finished. */
  backupId: string;
}
const backupsInProgress = new Map<string, BackupInProgressEntry>();

export function getBackupsInProgress(): Array<{ vmUuid: string; vmName: string; startedAt: string; triggerType: BackupTrigger }> {
  return Array.from(backupsInProgress.entries()).map(([vmUuid, { vmName, startedAt, triggerType }]) => ({
    vmUuid, vmName, startedAt, triggerType,
  }));
}

// VMs with a backup being read, for a restore or a check. None of that VM's backups may go meanwhile,
// by hand or by age: the one being read can stand on any of them.
const beingRead = new Map<string, number>();

export async function whileReadingBackups<T>(vmUuid: string, work: () => Promise<T>): Promise<T> {
  beingRead.set(vmUuid, (beingRead.get(vmUuid) ?? 0) + 1);
  try {
    return await work();
  } finally {
    const left = beingRead.get(vmUuid)! - 1;
    if (left > 0) beingRead.set(vmUuid, left);
    else beingRead.delete(vmUuid);
  }
}

// ─── Schedule persistence ─────────────────────────────────────────────────────

/**
 * Reads the schedule store.
 *
 * Only a genuinely absent file counts as "no schedules". Anything else — a
 * truncated write, a JSON syntax error, EACCES after a botched chown — throws.
 * Swallowing those into `{}` was indistinguishable from an empty store, and the
 * next write would then persist that emptiness, permanently deleting
 * every other VM's schedule while the scheduler silently stopped backing
 * anything up. Callers that only display schedules use `readSchedulesForDisplay`.
 */
export async function readSchedules(): Promise<Record<string, BackupSchedule>> {
  let raw: string;
  try {
    raw = await fs.readFile(schedulesFile(), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return {};
    throw new Error(`Could not read ${schedulesFile()}: ${String(err)}`);
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('expected a JSON object of vmUuid -> schedule');
    }
    return parsed as Record<string, BackupSchedule>;
  } catch (err) {
    throw new Error(`${schedulesFile()} is corrupt and was left untouched: ${String(err)}`);
  }
}

/**
 * The read-only variant, for pages that list schedules alongside other data.
 * A corrupt store degrades those views to "no schedule" instead of 500-ing the
 * whole backups page — but it is logged, and it can never reach a write path.
 */
export async function readSchedulesForDisplay(): Promise<Record<string, BackupSchedule>> {
  try {
    return await readSchedules();
  } catch (err) {
    console.error(`[backup] ${String(err)}`);
    return {};
  }
}

export async function writeSchedules(schedules: Record<string, BackupSchedule>): Promise<void> {
  await replaceFile(schedulesFile(), JSON.stringify(schedules, null, 2));
}

export async function getSchedule(vmUuid: string): Promise<BackupSchedule | null> {
  const all = await readSchedules();
  return all[vmUuid] ?? null;
}

/** Display-path lookup — a corrupt store reads as "no schedule" rather than an error. */
export async function getScheduleForDisplay(vmUuid: string): Promise<BackupSchedule | null> {
  return (await readSchedulesForDisplay())[vmUuid] ?? null;
}

// amendSchedule/deleteSchedule are read-modify-writes of one shared file, and the
// scheduler fires every due VM concurrently (all schedules created through the
// dialog default to 02:00, so several really do land in the same tick). Without
// this, two writers both read the pre-update snapshot and the second silently
// reverts the first — losing a freshly computed nextRunAt, or an operator's mode
// change saved while a scheduler write was in flight.
let scheduleWriteQueue: Promise<unknown> = Promise.resolve();

function withScheduleLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = scheduleWriteQueue.then(fn, fn);
  // Keep the chain alive after a rejection, but never leave it unhandled.
  scheduleWriteQueue = run.catch(() => {});
  return run;
}

/** Changes some of a VM's schedule. One that was deleted meanwhile stays deleted. */
export async function amendSchedule(vmUuid: string, changes: Partial<BackupSchedule>): Promise<void> {
  await withScheduleLock(async () => {
    const all = await readSchedules();
    if (!all[vmUuid]) return;
    all[vmUuid] = { ...all[vmUuid], ...changes };
    await writeSchedules(all);
  });
}

/**
 * Builds and stores a VM's schedule with the current stored value in hand,
 * entirely inside the lock.
 *
 * `getSchedule` and then a write looks equivalent but is not: the read
 * happens outside the lock, so a scheduler write landing in between is read
 * back stale and written over. That matters for the fields the caller is
 * *preserving* rather than setting — `lastRunAt`, `lastRunStatus`, `lastError`
 * — which is exactly what a run in flight is updating.
 *
 * The mutator receives null when no schedule exists yet.
 */
export async function updateSchedule(
  vmUuid: string,
  build: (current: BackupSchedule | null) => BackupSchedule,
): Promise<BackupSchedule> {
  return withScheduleLock(async () => {
    const all = await readSchedules();
    const next = build(all[vmUuid] ?? null);
    all[vmUuid] = next;
    await writeSchedules(all);
    return next;
  });
}

export async function deleteSchedule(vmUuid: string): Promise<void> {
  await withScheduleLock(async () => {
    const all = await readSchedules();
    if (!all[vmUuid]) return;
    delete all[vmUuid];
    await writeSchedules(all);
  });
}

// ─── Listing ──────────────────────────────────────────────────────────────────

/** A backup directory that carries no usable manifest, and why. */
export interface UnusableBackupDir {
  id: string;
  /**
   * `incomplete` — no `.complete` marker: a run that never finished.
   * `unreadable` — marked complete, but the manifest could not be read or parsed.
   */
  why: 'incomplete' | 'unreadable';
  detail?: string;
  sizeBytes: number;
  mtimeMs: number;
}

interface ManifestScan {
  manifests: BackupManifest[];
  unusable: UnusableBackupDir[];
}

/**
 * Whether a directory with no usable manifest is the backup being written right
 * now, and so should not be reported as leftover data.
 *
 * Narrow on purpose. It answers only "is this junk?", and is never consulted
 * about a directory that *does* hold a readable manifest — a backup that has
 * finished writing its manifest is still registered as in progress for the rest
 * of `_createBackupInner`, and hiding it there cost that backup its checkpoint.
 * Only `incomplete` qualifies: a directory whose manifest cannot be read is a
 * real problem whether or not a backup is running.
 */
export function isSuppressedInFlightDir(
  dir: Pick<UnusableBackupDir, 'id' | 'why'>,
  inFlightId: string | undefined,
): boolean {
  return dir.why === 'incomplete' && inFlightId !== undefined && dir.id === inFlightId;
}

/** The folders in one of ours. None if it isn't there, as the first backup makes it, and nothing else is taken for "none". */
async function foldersIn(dir: string): Promise<string[]> {
  try {
    return (await fs.readdir(dir, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

/** The VMs with backups. What else is in there isn't VirtPilot's: a volume's own `lost+found`, or what a NAS puts in every folder. */
async function vmsWithBackups(): Promise<string[]> {
  await assertFolderReady(backupFolder(), { toRead: true });
  return (await foldersIn(backupRoot())).filter(isVmFolder);
}

/**
 * Reads every backup manifest under a VM, and reports the directories it could
 * not use rather than silently dropping them.
 *
 * The distinction matters because both retention and checkpoint reconciliation
 * act destructively on the result. A manifest that is merely *unreadable* — a
 * transient EIO, an NFS stall, a truncated file — used to be indistinguishable
 * from a backup that does not exist, which made an incremental's parent look
 * like a childless leaf and let retention delete it. The peel loop then
 * cascaded, so one bad read could take the whole chain.
 */
async function scanManifests(vmUuid: string): Promise<ManifestScan> {
  await assertFolderReady(backupFolder(), { toRead: true });
  const dir = vmBackupDir(vmUuid);
  const subdirs = (await foldersIn(dir)).filter(isBackupId);

  // The backup this VM is copying right now has no `.complete` marker yet, and
  // reporting it as leftover junk while its progress bar is on screen is both
  // alarming and wrong. The sweep already skips it; the alert and the size
  // totals have to as well.
  //
  // This ONLY suppresses the unusable classification, never a manifest — see
  // the filter below. Skipping the directory outright was a genuine disaster:
  // `reconcileCheckpoints` runs at the end of `_createBackupInner`, while the
  // in-progress entry is still registered, so hiding the directory hid the
  // manifest that had just been written — and reconcile then deleted the
  // checkpoint that backup had just created as unreferenced. Every
  // incremental-mode run destroyed its own checkpoint and left a manifest
  // claiming otherwise, so no chain could ever form.
  const inFlightId = backupsInProgress.get(vmUuid)?.backupId;

  const results = await Promise.all(
    subdirs.map(async (entry): Promise<BackupManifest | UnusableBackupDir> => {
      const bdir = path.join(dir, entry);
      const describe = async (why: UnusableBackupDir['why'], detail?: string): Promise<UnusableBackupDir> => ({
        id: entry,
        why,
        detail,
        sizeBytes: await dirSizeBytes(bdir),
        // The newest timestamp anywhere in the directory, not the directory's
        // own. A directory's mtime only moves when an entry is created or
        // removed, and a push-mode backup creates all its target files up front
        // and then writes into them for hours — so the directory alone can look
        // untouched since the job started while qemu is still filling it.
        mtimeMs: await newestMtimeMs(bdir),
      });

      try {
        await fs.access(path.join(bdir, '.complete'));
      } catch (err) {
        // Only a genuinely absent marker means "never finished". A permissions
        // or I/O error on the probe says nothing about the backup, and letting
        // it read as `incomplete` would put a complete backup in front of the
        // sweep's rm -rf.
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return describe('incomplete');
        return describe('unreadable', `could not check the completion marker: ${failureOf(err).error.slice(0, 160)}`);
      }
      try {
        const manifest = JSON.parse(await fs.readFile(path.join(bdir, 'manifest.json'), 'utf8')) as BackupManifest;
        if (!Array.isArray(manifest?.disks)) throw new Error('it lists no disks');
        // Where it is says which backup it is, whatever it was copied from.
        return { ...manifest, id: entry, vmUuid };
      } catch (err) {
        return describe('unreadable', failureOf(err).error.slice(0, 200));
      }
    }),
  );

  const manifests: BackupManifest[] = [];
  const unusable: UnusableBackupDir[] = [];
  for (const r of results) {
    if (!('why' in r)) {
      // A readable manifest is always reported, in-flight or not. Everything
      // downstream — the chain walk, retention, checkpoint reconciliation —
      // depends on seeing every backup that exists.
      manifests.push(r);
    } else if (!isSuppressedInFlightDir(r, inFlightId)) {
      unusable.push(r);
    }
  }
  return { manifests, unusable };
}

export async function listBackupsForVm(vmUuid: string): Promise<BackupEntry[]> {
  return buildBackupEntries(vmUuid, (await scanManifests(vmUuid)).manifests);
}

async function buildBackupEntries(vmUuid: string, manifests: BackupManifest[]): Promise<BackupEntry[]> {
  const byId = new Map(manifests.map((m) => [m.id, m]));

  const sizes = new Map<string, number>();
  const verifies = new Map<string, BackupVerifyRecord>();
  await Promise.all(
    manifests.map(async (m) => {
      sizes.set(m.id, await dirSizeBytes(backupDir(vmUuid, m.id)));
      const rec = await readVerifyRecord(vmUuid, m.id);
      if (rec) verifies.set(m.id, rec);
    }),
  );

  const dependents = new Set<string>();
  for (const m of manifests) {
    if (m.parentBackupId) dependents.add(m.parentBackupId);
  }

  // Walk to the root of the chain. A missing link anywhere above means the
  // image cannot be read end to end, so the backup is not restorable — say so
  // rather than letting the operator find out during a recovery.
  const walkChain = (m: BackupManifest): { broken: boolean; totalBytes: number } => {
    let totalBytes = 0;
    const seen = new Set<string>();
    let cur: BackupManifest | undefined = m;
    while (cur) {
      if (seen.has(cur.id)) return { broken: true, totalBytes }; // cycle — corrupt metadata
      seen.add(cur.id);
      totalBytes += sizes.get(cur.id) ?? 0;
      if ((cur.kind ?? 'full') === 'full' || !cur.parentBackupId) return { broken: false, totalBytes };
      const parent: BackupManifest | undefined = byId.get(cur.parentBackupId);
      if (!parent) return { broken: true, totalBytes };
      cur = parent;
    }
    return { broken: true, totalBytes };
  };

  return manifests
    .map((m): BackupEntry => {
      const { broken, totalBytes } = walkChain(m);
      return {
        id: m.id,
        vmUuid: m.vmUuid,
        vmName: m.vmName,
        createdAt: m.createdAt,
        sizeBytes: sizes.get(m.id) ?? 0,
        consistency: deriveConsistency(m.vmStateAtBackup ?? 'running', m.consistent),
        triggerType: m.triggerType,
        scheduleFrequency: m.scheduleFrequency,
        vmStateAtBackup: m.vmStateAtBackup,
        retentionDays: m.retentionDays,
        disks: m.disks,
        kind: m.kind ?? 'full',
        parentBackupId: m.parentBackupId,
        method: m.method,
        compressed: m.compressed,
        // Notes from before 2.13.2 carry long dashes; the degraded-chain alert matches on their wording.
        notes: m.notes?.map(plainDashes),
        hasCheckpoint: !!m.checkpointName,
        chainRequested: !!m.chainRequested,
        chainBroken: broken,
        hasDependents: dependents.has(m.id),
        chainSizeBytes: totalBytes,
        ...(verifies.has(m.id) ? { lastVerify: verifies.get(m.id) } : {}),
      };
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/**
 * The other host that made backups of a VM. Two can have theirs in one folder on a NAS, or this one was
 * given the folder of one that is gone. Either way a VM that isn't here isn't known to be deleted.
 */
const otherHostOf = (manifests: readonly BackupManifest[]): string | undefined =>
  manifests.find((m) => m.hostname && m.hostname !== os.hostname())?.hostname;

export async function getBackupManifest(vmUuid: string, id: string): Promise<BackupManifest | null> {
  return (await scanManifests(vmUuid)).manifests.find((manifest) => manifest.id === id) ?? null;
}

interface VmBackups { summary: BackupVmSummary; backups: BackupEntry[]; unusable: UnusableBackupDir[] }

/** Everything there is for every VM with backups or a schedule. */
async function readAllBackups(): Promise<VmBackups[]> {
  const schedules = await readSchedulesForDisplay();
  // Not knowing which VMs there are doesn't make an orphan of any of these.
  const names = await listDomains().then((vms) => new Map(vms.map((vm) => [vm.id, vm.name])), () => null);
  const all: VmBackups[] = [];
  for (const vmUuid of new Set([...await vmsWithBackups(), ...Object.keys(schedules)])) {
    const { manifests, unusable } = await scanManifests(vmUuid);
    const schedule = schedules[vmUuid] ?? null;
    if (manifests.length === 0 && unusable.length === 0 && !schedule) continue;
    const backups = await buildBackupEntries(vmUuid, manifests);
    const vmExists = names === null || names.has(vmUuid);
    all.push({
      backups,
      unusable,
      summary: {
        vmUuid,
        // What it is called now, then, or when it was scheduled.
        vmName: names?.get(vmUuid) ?? backups[0]?.vmName ?? schedule?.vmName ?? vmUuid,
        backupCount: backups.length,
        totalSizeBytes: backups.reduce((sum, b) => sum + b.sizeBytes, 0),
        unusableSizeBytes: unusable.reduce((sum, u) => sum + u.sizeBytes, 0),
        unusableCount: unusable.length,
        lastBackupAt: backups[0]?.createdAt ?? null,
        schedule,
        vmExists,
        madeOn: vmExists ? undefined : otherHostOf(manifests),
      },
    });
  }
  return all;
}

export const listAllVmBackupSummaries = async (): Promise<BackupVmSummary[]> => (await readAllBackups()).map(({ summary }) => summary);

/**
 * The names a VM's backups keep disks under. A new disk can't have one: restoring an older backup
 * would put another disk's contents in it. Null while they can't be read.
 */
export async function diskNamesInBackups(vmUuid: string): Promise<string[] | null> {
  try {
    const { manifests, unusable } = await scanManifests(vmUuid);
    return unusable.some((u) => u.why === 'unreadable') ? null : [...new Set(manifests.flatMap((m) => m.disks.map((disk) => disk.filename)))];
  } catch {
    return null;
  }
}

// ─── Incremental chain planning ──────────────────────────────────────────────

export interface IncrementalReadiness {
  /** True when the next backup can legitimately be an incremental. */
  ready: boolean;
  parent?: BackupEntry;
  parentCheckpoint?: string;
  /** Number of incrementals already layered on the most recent full. */
  chainLength: number;
  /** Why an incremental is not possible right now. */
  reason?: string;
  /**
   * There is nothing to chain onto because this VM has no backups at all.
   *
   * A flag rather than a comparison against `reason`: the previous version of
   * this code tested `reason !== 'no full backup exists yet'`, and rewording
   * that string silently made the branch it guarded unreachable.
   */
  firstBackup?: boolean;
}

/**
 * Decides whether an incremental can be taken, and from where.
 *
 * Every condition here is a hard requirement of qemu's dirty-bitmap machinery:
 * the parent's checkpoint has to still exist inside libvirt (the bitmap lives
 * in the qcow2, not in our manifest), the domain has to be running for libvirt
 * to read it, and the parent's own chain has to be intact or the new link would
 * extend a chain that cannot be read back.
 */
async function assessIncrementalReadiness(vmUuid: string, live: boolean, disks: ReadonlyArray<{ target: string; filename: string }>): Promise<IncrementalReadiness> {
  const backups = await listBackupsForVm(vmUuid);
  const chainLength = countChainLength(backups);
  const notReady = (reason: string, more: Partial<IncrementalReadiness> = {}): IncrementalReadiness => ({ ready: false, chainLength, reason, ...more });

  if (!live) return notReady('the VM was off, and only a running one can say what has changed');
  if (!(await libvirtBackup.isBackupSupported())) return notReady('this host\'s libvirt does not support incremental backups');

  // The newest complete backup is the only valid parent: chaining onto an older
  // one would silently discard everything written since.
  const parent = backups.find((b) => !b.chainBroken);
  if (!parent) return notReady('this is the first backup of this VM', { firstBackup: true });
  if (parent.id !== backups[0]?.id) return notReady('the most recent backup is unreadable, so a new link would be built on a broken chain');
  // Says what is missing and why it is missing. A backup only carries a
  // checkpoint when it was itself taken with incremental backups switched on,
  // so a perfectly good full backup legitimately has none.
  if (!parent.hasCheckpoint) {
    return notReady('the previous backup carries no checkpoint to measure changes against (only backups taken with incremental backups switched on record one)');
  }
  // A disk added since has nothing in the parent to be an increment of.
  if (disks.some((disk) => !parent.disks.some((had) => had.target === disk.target && had.filename === disk.filename))) {
    return notReady('the VM has a disk that the previous backup does not');
  }
  const checkpoint = libvirtBackup.checkpointNameFor(parent.id);
  if (!(await libvirtBackup.checkpointExists(vmUuid, checkpoint))) {
    return notReady('what has changed since the previous backup is no longer on record, as after a restore');
  }
  return { ready: true, parent, parentCheckpoint: checkpoint, chainLength };
}

export interface IncrementalStatus {
  /** The host's libvirt/qemu can do incremental backups at all. */
  supported: boolean;
  /** Incrementals currently stacked on the newest full backup. */
  chainLength: number;
  /** The newest backup recorded a checkpoint, so the next run could chain onto it. */
  canChain: boolean;
}

/** Cheap enough for every poll of a VM's page. The answer that counts is `assessIncrementalReadiness`, when a backup runs. */
export async function getIncrementalStatus(backups: BackupEntry[]): Promise<IncrementalStatus> {
  return {
    supported: await libvirtBackup.isBackupSupported(),
    chainLength: countChainLength(backups),
    canChain: !!backups[0] && !backups[0].chainBroken && backups[0].hasCheckpoint,
  };
}

/** How many incrementals sit on top of the most recent full backup. */
function countChainLength(backups: BackupEntry[]): number {
  let n = 0;
  for (const b of backups) {
    // backups are newest-first
    if (b.kind === 'incremental') n++;
    else break;
  }
  return n;
}

// ─── Create backup ────────────────────────────────────────────────────────────

export interface CreateBackupOptions {
  triggerType: BackupTrigger;
  scheduleFrequency?: BackupFrequency;
  retentionDaysOverride?: number | null;
  /** `auto` resolves against the schedule's mode; defaults to a full backup. */
  kind?: BackupKindRequest;
  /** Incremental-mode schedules force a full once the chain reaches this length. */
  fullEvery?: number;
}

export async function createBackup(vmUuidRaw: string, opts: CreateBackupOptions): Promise<BackupEntry> {
  const vmUuid = validateVmUuid(vmUuidRaw);
  if (backupsInProgress.has(vmUuid)) throw conflict('This VM is being backed up already.');
  const vm = await needVm(vmUuid);
  // One that is off has to stay off while its disks are read. One that runs can do as it likes.
  return whileHolding(vmUuid, 'it is being backed up', isLive(vm.status) ? HOLD_FROM_CHANGE : HOLD_DISKS, async () => {
    // Before its directory exists, so no scan can see that without knowing what it is.
    const id = backupId();
    backupsInProgress.set(vmUuid, { vmName: vm.name, startedAt: new Date().toISOString(), triggerType: opts.triggerType, backupId: id });
    try {
      return await takeBackup(vm, id, opts);
    } finally {
      backupsInProgress.delete(vmUuid);
    }
  });
}

/** A backup's directory, which qemu writes to as well as VirtPilot: see diskModes. */
async function makeBackupDir(vmUuid: string, id: string): Promise<string> {
  const dir = backupDir(vmUuid, id);
  const firstMade = await makeFolder(dir);
  const mode = (await diskModes(dir)).folder;
  // The backup folder itself is its owner's to set up, unless there was none.
  if (firstMade && backupRoot().startsWith(firstMade)) await fs.chmod(backupRoot(), mode).catch(() => {});
  await fs.chmod(vmBackupDir(vmUuid), mode).catch(() => {});
  await fs.chmod(dir, mode);
  await openWayTo(dir);
  return dir;
}

/** Deletes a backup's directory, and the VM's with it if that was the last. Not while its storage is away, or this never comes back. */
async function removeBackupFiles(vmUuid: string, id: string): Promise<void> {
  await assertFolderReady(backupFolder());
  await fs.rm(backupDir(vmUuid, id), { recursive: true, force: true });
  await fs.rmdir(vmBackupDir(vmUuid)).catch(() => { /* it has others */ });
}

const NVRAM_COPY = 'nvram.fd';
/** A backup's copy of the VM's UEFI variables, if it has one. */
export const nvramIn = (manifest: BackupManifest, bdir: string): string | null => (manifest.nvram ? path.join(bdir, NVRAM_COPY) : null);

const listed = (names: readonly string[]): string => names.join(names.length === 2 ? ' and ' : ', ');

async function takeBackup(vm: VmBasics, id: string, opts: CreateBackupOptions): Promise<BackupEntry> {
  const { id: vmUuid, name: vmName } = vm;
  const trace: TraceEntry[] = [];
  const notes: string[] = [];
  let bdir: string | null = null;
  let manifest: BackupManifest;
  let summary: string;

  try {
    const settings = await getUserSettings();
    const retentionDays = opts.retentionDaysOverride ?? settings.backup.retentionDays;
    await assertFolderReady(backupFolder());
    await settleLayers(vmUuid, trace);

    const definitions = await readDefinitions(vmUuid);
    const { live } = definitions;
    await openDisks(definitions.saved, trace);
    const { images, rest, notes: without } = planCopy(definitions, 'this backup');
    if (images.length === 0) throw conflict("None of this VM's disks is kept in an image file, so there is nothing to back up.");
    notes.push(...without);
    const names = await copyNames(vmUuid, images);
    // What a restore builds a VM from is the definition this one starts with next.
    const xml = await getVmXml(vmUuid);

    // ── Decide full vs incremental ──────────────────────────────────────────
    const requested: BackupKindRequest = opts.kind ?? 'full';
    const fullEvery = clampFullEvery(opts.fullEvery);
    let parent: BackupEntry | undefined;

    // Set when this run degraded to a full, so the note can be finalised after
    // the copy — only then is it known whether a checkpoint was actually laid
    // down, which is the difference between "this is the expected first run"
    // and "incrementals are silently not working".
    let degradedReason: string | undefined;

    if (requested !== 'full') {
      const readiness = await assessIncrementalReadiness(vmUuid, live, images.map(({ target }, i) => ({ target, filename: names[i] })));
      if (!readiness.ready) {
        // A schedule's very first run has nothing to chain onto and never did;
        // saying so would be noise. Every other cause is worth recording.
        if (requested === 'incremental' || !readiness.firstBackup) {
          degradedReason = readiness.reason;
        }
      } else if (readiness.chainLength >= fullEvery) {
        notes.push(`Chain reached ${readiness.chainLength} incrementals (limit ${fullEvery}) - took a fresh full backup.`);
      } else {
        parent = readiness.parent;
      }
    }

    // ── Copy ────────────────────────────────────────────────────────────────
    // Only leave a checkpoint behind when incrementals are actually being used:
    // it pins a dirty bitmap in the qcow2, which QEMU keeps up to date with
    // every write, and which has to go before a restore of a snapshot inside
    // the image. Somebody who never touches incrementals shouldn't pay for it.
    //
    // Asking for `incremental` (or a schedule running in incremental mode, which
    // sends `auto`) is the opt-in. The first such run finds no parent, takes a
    // full backup and lays down the checkpoint; the run after it can be a true
    // incremental.
    const wantsChain = requested !== 'full';
    const checkpointName = wantsChain && live && (await libvirtBackup.isBackupSupported())
      ? libvirtBackup.checkpointNameFor(id)
      : undefined;

    bdir = await makeBackupDir(vmUuid, id);
    const disks = images.map((disk, i): DiskCopySpec => ({
      target: disk.target,
      sourcePath: disk.source,
      format: disk.format,
      destPath: path.join(bdir!, names[i]),
      // In the image from the start, so that it is never there without what it is built on.
      // Relative, so that the whole backup tree can be moved.
      ...(parent ? { backing: `../${parent.id}/${names[i]}` } : {}),
    }));
    const nvram = await copyNvram(nvramOf(xml), path.join(bdir, NVRAM_COPY), trace).catch((err: unknown) => {
      notes.push(`Its UEFI variables could not be copied, so a new VM made from this backup may not find its boot loader. ${failureOf(err).error}`);
      return false;
    });
    // What is in it is what the disks held now, however long the copy takes.
    const createdAt = new Date().toISOString();
    const copy = await copyInFullIfNeedBe({
      vmUuid,
      live,
      disks,
      excludeTargets: rest,
      compress: settings.backup.compression,
      createCheckpoint: checkpointName,
      incrementalFrom: parent && libvirtBackup.checkpointNameFor(parent.id),
      label: libvirtBackup.checkpointNameFor(id),
      trace,
    }, notes);
    if (copy.inFull) parent = undefined;
    const kind: BackupKind = parent ? 'incremental' : 'full';
    notes.push(...copy.notes);

    // Now that the copy has run, say what actually happened: whether this run
    // has put right what kept it from being an incremental is only known here.
    if (degradedReason) {
      let outcome: string;
      if (copy.checkpointCreated) {
        outcome = 'This run has recorded a checkpoint, so the next one can be a true incremental.';
      } else if (!checkpointName) {
        // No checkpoint was ever asked for, because the conditions for one were
        // not met — the VM was off, or the host cannot do push-mode backups.
        // Blaming the copy method here would be wrong: it was never involved.
        outcome = 'No checkpoint was recorded, so the next run will be a full backup as well.';
      } else {
        // One was requested and the run still came back without it, which only
        // happens when the copy dropped off the libvirt tier.
        outcome = 'No checkpoint could be recorded, because the copy fell back to '
          + `${copy.method}, so the next run will be a full backup as well.`;
      }
      notes.push(`Took a full backup - ${degradedReason}. ${outcome}`);
    }

    manifest = {
      id,
      vmUuid,
      vmName,
      createdAt,
      virtpilotVersion: VERSION,
      triggerType: opts.triggerType,
      scheduleFrequency: opts.scheduleFrequency,
      kind,
      ...(parent ? { parentBackupId: parent.id } : {}),
      ...(copy.checkpointCreated && checkpointName ? { checkpointName } : {}),
      ...(wantsChain ? { chainRequested: true } : {}),
      method: copy.method,
      compressed: copy.compressed,
      ...(notes.length ? { notes } : {}),
      consistent: copy.consistent,
      vmStateAtBackup: definitions.memorySaved && !live ? 'saved' : isLive(vm.status) === live ? vm.status : live ? 'running' : 'stopped',
      hostname: os.hostname(),
      vmConfig: { cpus: vm.cpus, memoryMb: vm.memoryMb },
      disks: await Promise.all(disks.map(async ({ target, sourcePath, destPath, backing }): Promise<BackupDiskEntry> => ({
        target,
        filename: path.basename(destPath),
        format: 'qcow2',
        sizeBytes: (await fs.stat(destPath)).size,
        originalPath: sourcePath,
        ...(parent && backing ? { backingFilename: backing } : {}),
      }))),
      ...(nvram ? { nvram: NVRAM_COPY } : {}),
      // What the saved definition holds, which is what a restore gets. From the XML kept below,
      // so a libvirt hiccup with the disks already copied can't leave a backup saying it had none.
      nics: parseInterfacesFromXml(xml),
      vmMeta: encodeMetaForManifest(await getVmMeta(vmUuid)),
      libvirtXml: xml,
      retentionDays,
    };

    await fs.writeFile(path.join(bdir, 'manifest.json'), JSON.stringify(manifest, null, 2), { encoding: 'utf8', mode: 0o600 });
    await fs.writeFile(path.join(bdir, '.complete'), '', 'utf8');

    summary = `Backup ${id} created (${kind}, ${disks.length} disk(s), method=${copy.method}, consistent=${copy.consistent})`;
  } catch (err) {
    // Left to the sweep if its storage is what went.
    if (bdir) await removeBackupFiles(vmUuid, id).catch(() => {});
    // A checkpoint may have been created before the failure; without a manifest
    // referencing it, it would linger as a bitmap on the disk forever.
    await reconcileCheckpoints(vmUuid).catch(() => {});
    await appendLog({ type: 'backup.create', subject: vmName, subjectUuid: vmUuid, status: 'error', output: failureForLog(err) });
    throw err;
  }

  // The backup is there and can be restored. Nothing from here on may undo it, or
  // pass for its failure: a retention pass that threw once deleted a good one.
  await appendLog({ type: 'backup.create', subject: vmName, subjectUuid: vmUuid, status: 'success', output: [summary, ...notes].join('\n') });
  await applyRetention(vmUuid).catch((err: unknown) => {
    console.warn(`[backup] Retention pass failed after ${id}: ${failureOf(err).error}`);
  });
  // Only after the manifest is on disk, so the checkpoint we just created is
  // recognised as belonging to a real backup.
  await reconcileCheckpoints(vmUuid).catch(() => { /* best-effort tidy-up */ });
  const all = await listBackupsForVm(vmUuid).catch(() => []);
  return all.find((b) => b.id === id) ?? (await buildBackupEntries(vmUuid, [manifest]))[0];
}

function clampFullEvery(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_FULL_EVERY;
  return Math.max(1, Math.min(MAX_FULL_EVERY, Math.trunc(value)));
}

// An incremental has exactly one mechanism, so it cannot degrade to a lesser
// tier the way a full backup can. When it fails, retry the whole thing as a
// full backup rather than leaving the operator with no backup at all.
async function copyInFullIfNeedBe(opts: DiskCopyOptions, notes: string[]): Promise<DiskCopyResult & { inFull: boolean }> {
  if (opts.incrementalFrom) {
    try {
      return { ...(await copyVmDisks(opts)), inFull: false };
    } catch (err) {
      // A full one is larger still.
      if (failureOf(err).status === 507 || !await libvirtBackup.canCopyAgain(opts.vmUuid)) throw err;
      notes.push(`It could not be an incremental, so it was taken in full. ${failureOf(err).error}`);
      // libvirt makes the checkpoint when the job *starts*, so a job that failed
      // afterwards leaves it behind, and the next try would collide with it.
      const name = opts.createCheckpoint;
      if (name && await libvirtBackup.checkpointExists(opts.vmUuid, name)) await libvirtBackup.deleteCheckpoint(opts.vmUuid, name);
    }
  }
  const disks = opts.disks.map(({ backing: _none, ...disk }) => disk);
  return { ...(await copyVmDisks({ ...opts, disks, incrementalFrom: undefined })), inFull: true };
}

// ─── Checkpoint housekeeping ─────────────────────────────────────────────────

/**
 * Drops libvirt checkpoints that no longer correspond to a complete backup.
 *
 * Each checkpoint holds a persistent dirty bitmap inside the qcow2, so an
 * abandoned one costs space and slows the guest's writes forever. Only
 * VirtPilot's own `vpbk-` checkpoints are touched.
 */
export async function reconcileCheckpoints(vmUuid: string): Promise<void> {
  const names = await libvirtBackup.listCheckpointNames(vmUuid);
  const ours = names.filter(libvirtBackup.isVirtpilotCheckpoint);
  if (ours.length === 0) return;

  const { manifests, unusable } = await scanManifests(vmUuid);
  // A manifest that could not be read is not evidence that its checkpoint is
  // stale — dropping it on that basis costs the next incremental for no reason.
  // Leaving a genuinely orphaned checkpoint until the next pass is the cheaper
  // mistake of the two.
  const unreadable = unusable.filter((u) => u.why === 'unreadable');
  if (unreadable.length > 0) {
    console.warn(
      `[backup] Skipping checkpoint reconciliation for ${vmUuid}: `
      + `${unreadable.length} manifest(s) could not be read (${unreadable.map((u) => u.id).join(', ')})`,
    );
    return;
  }

  const live = new Set(manifests.map((m) => m.checkpointName).filter((n): n is string => !!n));

  for (const name of ours) {
    if (live.has(name)) continue;
    await libvirtBackup.deleteCheckpoint(vmUuid, name).catch((err: unknown) => {
      // libvirt can't while the VM is off. The next backup of it running does.
      console.warn(`[backup] Could not delete stale checkpoint ${name} for ${vmUuid}: ${failureOf(err).error}`);
    });
  }
}

// ─── Delete backup ────────────────────────────────────────────────────────────

/** Refused because others are built on it. The page offers to delete them all. */
export class NeedsCascade extends HttpError {}

/**
 * Removes a backup's files and its libvirt checkpoint.
 *
 * Refuses when another backup layers on top of this one — deleting it would
 * silently break every incremental above it. Pass `cascade` to remove the whole
 * subtree instead.
 */
export async function deleteBackup(vmUuid: string, id: string, opts: { cascade?: boolean } = {}): Promise<void> {
  await assertFolderReady(backupFolder());
  if (backupsInProgress.has(vmUuid)) throw conflict('That has to wait: this VM is being backed up.');
  if (beingRead.has(vmUuid)) throw conflict("That has to wait: one of this VM's backups is being restored or verified.");
  const backups = await listBackupsForVm(vmUuid);
  const target = backups.find((b) => b.id === id);

  // An id with no manifest (already half-deleted) still gets its directory
  // cleared, so a corrupt entry can never become undeletable.
  if (!target) {
    if (!(await foldersIn(vmBackupDir(vmUuid))).includes(id)) throw notFound('Backup not found');
    await removeBackupFiles(vmUuid, id);
    return;
  }

  const descendants = collectDescendants(backups, id);
  if (descendants.length > 0 && !opts.cascade) {
    const names = descendants
      .map((d) => new Date(d.createdAt).toISOString().replace('T', ' ').slice(0, 16))
      .join(', ');
    throw new NeedsCascade(409, `${descendants.length} incremental backup(s) depend on this one (${names}). ` +
      'Delete them first, or use the "delete this and everything built on it" option.');
  }

  // Newest first, so the tree is never momentarily missing a middle link.
  for (const d of [...descendants].sort((a, b) => b.createdAt.localeCompare(a.createdAt))) {
    await removeBackupFiles(vmUuid, d.id);
    await dropCheckpointFor(vmUuid, d.id);
  }
  await removeBackupFiles(vmUuid, id);
  await dropCheckpointFor(vmUuid, id);
}

function collectDescendants(backups: BackupEntry[], rootId: string): BackupEntry[] {
  const childrenOf = new Map<string, BackupEntry[]>();
  for (const b of backups) {
    if (!b.parentBackupId) continue;
    const list = childrenOf.get(b.parentBackupId) ?? [];
    list.push(b);
    childrenOf.set(b.parentBackupId, list);
  }
  const out: BackupEntry[] = [];
  const stack = [rootId];
  const seen = new Set<string>([rootId]);
  while (stack.length) {
    for (const child of childrenOf.get(stack.pop()!) ?? []) {
      if (seen.has(child.id)) continue; // defensive: corrupt metadata could cycle
      seen.add(child.id);
      out.push(child);
      stack.push(child.id);
    }
  }
  return out;
}

async function dropCheckpointFor(vmUuid: string, id: string): Promise<void> {
  const name = libvirtBackup.checkpointNameFor(id);
  try {
    if (await libvirtBackup.checkpointExists(vmUuid, name)) {
      await libvirtBackup.deleteCheckpoint(vmUuid, name);
    }
  } catch (err) {
    // Losing a checkpoint costs the next incremental, not the backup itself.
    console.warn(`[backup] Could not delete checkpoint ${name} for ${vmUuid}: ${failureOf(err).error}`);
  }
}

// ─── Restore backup ───────────────────────────────────────────────────────────

/**
 * Restores a backup's disk images over an existing VM's disks, each found by its name: a target
 * such as vdb can have become another disk's since.
 *
 * Every image is written beside the disk it replaces first, whole, whatever the backup is layered
 * on. Only then do they all change places, so a restore that fails leaves the VM as it was. Returns
 * what the VM is left with that isn't in the backup, or the other way round.
 */
export async function restoreBackup(sourceVmUuid: string, id: string, targetVmUuid?: string): Promise<{ warnings: string[] }> {
  const vmUuid = validateVmUuid(targetVmUuid ?? sourceVmUuid);
  // Only a VM libvirt says it doesn't have counts as gone.
  if (!await findVm(vmUuid)) throw conflict('This VM no longer exists. Restore the backup as a new VM instead.');
  const restore = async (): Promise<{ warnings: string[] }> => {
    const trace: TraceEntry[] = [];
    const warnings: string[] = [];
    const { manifest, bdir } = await openBackupForRestore(sourceVmUuid, id);
    const { name: vmName } = await assertOff(vmUuid);
    const snapshots = await readSnapshots(vmUuid);
    if (snapshots.length > 0) {
      const them = snapshots.length === 1 ? 'it' : 'them';
      throw conflict(`This VM has ${snapshots.length === 1 ? 'the snapshot' : 'the snapshots'} ${namesOf(snapshots)}, and a restore replaces the disks ${them === 'it' ? 'it belongs' : 'they belong'} to. Delete ${them} first, or restore the backup as a new VM.`);
    }
    await openDisks((await readDefinitions(vmUuid)).saved, trace);
    // So that each disk is one file again, with its own name.
    await mergeEverything(vmUuid, trace);

    const images = (await readDefinitions(vmUuid)).saved.filter(isImage);
    const names = await copyNames(vmUuid, images, { evenIfClosed: true });
    const swaps = manifest.disks.flatMap((had) => {
      const filename = assertSafeBackupDiskFilename(had.filename);
      // Before 2.9.0 a backup taken with a snapshot active was named after its layer.
      const at = names.findIndex((name, i) => name === filename || layerTarget(filename, sourceVmUuid) === images[i].target);
      return at < 0 ? [] : [{ from: path.join(bdir, filename), disk: images[at], arriving: path.join(path.dirname(images[at].source), arrivingName()) }];
    });
    const gone = manifest.disks.filter((had) => !swaps.some(({ from }) => path.basename(from) === path.basename(had.filename))).map((had) => had.filename);
    if (swaps.length === 0) throw conflict(`None of the disks in this backup (${listed(gone)}) is attached to this VM. Restore the backup as a new VM instead.`);
    await assertNothingBuiltOn(vmUuid, swaps.map(({ disk }) => disk));
    if (gone.length > 0) warnings.push(`${listed(gone)} ${gone.length === 1 ? 'was' : 'were'} left out, as this VM doesn't have ${gone.length === 1 ? 'it' : 'them'} attached any more. Restore the backup as a new VM to get ${gone.length === 1 ? 'it' : 'them'} back.`);
    const untouched = images.filter((disk) => !swaps.some((swap) => swap.disk === disk)).map((disk) => disk.target);
    if (untouched.length > 0) warnings.push(`${listed(untouched)} ${untouched.length === 1 ? 'is' : 'are'} not in the backup, and ${untouched.length === 1 ? 'was' : 'were'} left as ${untouched.length === 1 ? 'it is' : 'they are'}.`);
    for (const { disk } of swaps) {
      await assertFileReady(disk.source, { toRead: false });
      await assertCanWriteBeside(disk.source, 'Restore the backup as a new VM instead.');
    }

    try {
      await materialiseBackupDisks(swaps.map(({ from, disk, arriving }) => ({ src: from, dest: arriving, format: disk.format })), trace).catch((err: unknown) => {
        if (failureOf(err).status !== 507) throw err;
        throw new HttpError(507, `${failureOf(err).error} The disks this VM has now are only replaced once all of the backup has been written out beside them.`, err);
      });
      // Something outside VirtPilot may have started it in the hours that can have taken.
      await assertOff(vmUuid);
      // It would go on from there on disks that are no longer the ones it knows.
      await dropSavedMemory(vmUuid, trace);
      const tracked = await libvirtBackup.stopTracking(vmUuid, images.filter((disk) => disk.format === 'qcow2').map((disk) => disk.source));
      if (tracked) warnings.push('The next backup of this VM will be a full one.');
      for (const { disk, arriving } of swaps) {
        await fs.rename(arriving, disk.source);
        await openToQemu(disk.source);
      }
      // With the disks, as its boot entries are about what is on them.
      const nvram = nvramOf(await getVmXml(vmUuid));
      if (nvram) {
        await copyNvram(nvramIn(manifest, bdir), nvram, trace).catch((err: unknown) => {
          warnings.push(`Its UEFI variables are still the ones it had. ${failureOf(err).error}`);
        });
      }
    } finally {
      for (const { arriving } of swaps) await fs.rm(arriving, { force: true }).catch(() => {});
    }
    await forgetCachedChain(vmUuid);

    await appendLog({
      type: 'backup.restore',
      subject: vmName,
      subjectUuid: vmUuid,
      status: 'success',
      output: [`Restored from backup ${id} (${manifest.kind ?? 'full'}, source VM: ${manifest.vmName})`, ...warnings].join('\n'),
    });
    return { warnings };
  };
  return whileHolding(vmUuid, 'a backup is being restored to it', HOLD_EVERYTHING, () => whileReadingBackups(sourceVmUuid, restore));
}

async function assertOff(vmUuid: string): Promise<VmBasics> {
  const vm = await needVm(vmUuid);
  if (isLive(vm.status)) throw conflict('Stop the VM before restoring a backup to it.');
  return vm;
}

/**
 * Validates a backup is complete and readable and hands back its manifest.
 * Shared by the overwrite restore and the restore-into-a-new-VM flow.
 */
export async function openBackupForRestore(vmUuid: string, id: string): Promise<{ manifest: BackupManifest; bdir: string }> {
  const { manifests, unusable } = await scanManifests(vmUuid);
  const manifest = manifests.find((m) => m.id === id);
  if (!manifest) {
    const bad = unusable.find((dir) => dir.id === id);
    if (!bad) throw notFound('Backup not found');
    throw conflict(bad.why === 'incomplete' ? 'This backup was never finished, so there is nothing to restore.' : `This backup can't be read: ${bad.detail}`);
  }
  // An incremental whose ancestors have gone missing reads as a sparse image
  // full of holes — restoring it would hand back a silently corrupt disk.
  if ((await buildBackupEntries(vmUuid, manifests)).find((b) => b.id === id)?.chainBroken) {
    throw conflict('This incremental backup cannot be restored because one of the backups it builds on is missing. ' +
      'Restore an earlier full backup instead.');
  }
  return { manifest, bdir: backupDir(vmUuid, id) };
}

// Disk filenames (disk.qcow2, extra-disk-N.qcow2) are not VM-name-prefixed.
// Defend against a manifest crafted with `disk.filename = "../../etc/cron.d/x"`:
// strip directory components and validate the leaf name before joining.
export function assertSafeBackupDiskFilename(filename: string): string {
  const safe = path.basename(filename);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.qcow2$/i.test(safe)) {
    throw new HttpError(422, `Refusing to restore: invalid disk filename in manifest (${filename})`);
  }
  return safe;
}

/** Writes a backup's images out as ones that stand alone, whatever chain they sit on, under names nothing has yet. */
export async function materialiseBackupDisks(disks: ReadonlyArray<{ src: string; dest: string; format?: string }>, trace: TraceEntry[]): Promise<void> {
  await assertCopiesFit(disks.map(({ src, dest }) => ({ file: src, format: 'qcow2', dest })));
  for (const { src, dest, format = 'qcow2' } of disks) {
    await makeImage(dest, () => qemuImg(['convert', '-f', 'qcow2', '-O', format, src, dest], { timeout: ALL_DAY, trace }));
  }
}

// ─── Verification ─────────────────────────────────────────────────────────────

const verifyPath = (vmUuid: string, id: string) => path.join(backupDir(vmUuid, id), '.verify.json');

export async function readVerifyRecord(vmUuid: string, id: string): Promise<BackupVerifyRecord | null> {
  try {
    const rec = JSON.parse(await fs.readFile(verifyPath(vmUuid, id), 'utf8')) as BackupVerifyRecord;
    // A record written before 2.13.2 may carry long dashes in its summary.
    return { ...rec, summary: plainDashes(rec.summary) };
  } catch {
    return null;
  }
}

interface ImageCheck { ok: boolean; detail?: string }

/**
 * What `qemu-img check --output=json` found, or null if that isn't its report. It leaves out what it
 * found none of. Leaked clusters are untidy and no more: nothing is lost, only some space.
 */
export function readImageCheck(stdout: string): ImageCheck | null {
  let found: { corruptions?: number; leaks?: number; 'check-errors'?: number };
  try {
    found = JSON.parse(stdout.slice(stdout.indexOf('{'), stdout.lastIndexOf('}') + 1));
  } catch {
    return null;
  }
  if (found.corruptions) return { ok: false, detail: `${found.corruptions} corrupt cluster(s)` };
  if (found['check-errors']) return { ok: false, detail: `${found['check-errors']} part(s) of it could not be checked` };
  return found.leaks ? { ok: true, detail: `${found.leaks} leaked cluster(s)` } : { ok: true };
}

async function checkImage(imagePath: string): Promise<ImageCheck> {
  try {
    const out = await qemuImg(['check', '-U', '-f', 'qcow2', '--output=json', imagePath], { timeout: ALL_DAY });
    return readImageCheck(out) ?? { ok: false, detail: 'qemu-img said nothing about it' };
  } catch (err) {
    // It fails for whatever it finds, with its report all the same.
    return readImageCheck(String((err as { stdout?: unknown })?.stdout ?? '')) ?? { ok: false, detail: failureOf(err).error.slice(0, 200) };
  }
}

/**
 * Proves a backup is actually restorable, rather than merely present.
 *
 * An incremental is only as good as every backup beneath it, and nothing else
 * in the product reads those images between the day they are written and the
 * day someone needs them. This walks the whole chain, confirms each link is on
 * disk, and asks qemu-img to check each image.
 */
export const verifyBackup = (vmUuid: string, id: string): Promise<BackupVerifyResult> => whileReadingBackups(vmUuid, async () => {
  const entries = await listBackupsForVm(vmUuid);
  const byId = new Map(entries.map((b) => [b.id, b]));
  const target = byId.get(id);
  if (!target) throw notFound('Backup not found');

  // Collect the chain root-first so the report reads bottom-up.
  const chain: BackupEntry[] = [];
  const seen = new Set<string>();
  let cur: BackupEntry | undefined = target;
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    chain.unshift(cur);
    cur = cur.parentBackupId ? byId.get(cur.parentBackupId) : undefined;
  }

  const links: BackupVerifyLink[] = [];
  // A chain whose root is an incremental is missing its ancestors entirely.
  const rootMissing = chain[0]?.kind === 'incremental';

  for (const b of chain) {
    for (const disk of b.disks) {
      const filename = path.basename(disk.filename);
      const abs = path.join(backupDir(vmUuid, b.id), filename);
      if (!await fileExists(abs)) {
        links.push({ backupId: b.id, kind: b.kind, target: disk.target, filename, present: false, ok: false, detail: 'image missing' });
        continue;
      }
      const res = await checkImage(abs);
      links.push({ backupId: b.id, kind: b.kind, target: disk.target, filename, present: true, ...res });
    }
  }

  const bad = links.filter((l) => !l.ok);
  const ok = bad.length === 0 && !rootMissing;
  const summary = rootMissing
    ? `Chain is incomplete because the full backup underneath ${chain[0]?.id} is missing`
    : ok
      ? `Verified ${links.length} image(s) across ${chain.length} backup(s) in the chain`
      : `${bad.length} of ${links.length} image(s) failed: ${bad.map((b) => `${b.backupId}/${b.filename} (${b.detail})`).join('; ')}`;

  const result: BackupVerifyResult = { backupId: id, ok, checkedAt: new Date().toISOString(), links, summary };

  await fs.writeFile(
    verifyPath(vmUuid, id),
    JSON.stringify({ checkedAt: result.checkedAt, ok, summary } satisfies BackupVerifyRecord, null, 2),
    'utf8',
  ).catch(() => { /* the record is a convenience, not the result */ });

  await appendLog({
    type: 'backup.verify',
    subject: target.vmName,
    subjectUuid: vmUuid,
    status: ok ? 'success' : 'error',
    output: summary,
  });

  return result;
});

// ─── Alerting ─────────────────────────────────────────────────────────────────

export interface BackupAlert {
  /** Null for one that is about every VM. */
  vmUuid: string | null;
  vmName: string;
  severity: 'error' | 'warning';
  kind: 'folder-unavailable' | 'schedules-unreadable' | 'schedule-failed' | 'chain-broken' | 'schedule-overdue' | 'verify-failed' | 'incremental-degraded' | 'orphaned-data';
  message: string;
}

// One degraded run is the expected bootstrap after switching a schedule to
// incremental, so it is not worth an alert. Two in a row means the libvirt
// push-mode tier is failing every time and the schedule is quietly writing a
// full backup every night while still reporting success.
const DEGRADED_RUN_ALERT_THRESHOLD = 2;

/**
 * How many of the most recent backups *tried* to extend an incremental chain
 * and came back without a checkpoint.
 *
 * Counted newest-first and stopped at the first backup that recorded one,
 * because that backup is a working chain root — everything older is history.
 *
 * `chainRequested` is what keeps this honest. Counting every checkpoint-less
 * backup instead would mean that switching a long-standing full-mode schedule
 * to incremental raised the alert immediately, off the back of history that
 * predates the setting and was never meant to chain. Backups written before
 * 2.9 carry no flag and so are never counted, which stops the count at the
 * upgrade boundary rather than misreading it.
 */
export function countConsecutiveNonChainingFulls(
  backups: Pick<BackupEntry, 'hasCheckpoint' | 'chainRequested'>[],
): number {
  let n = 0;
  for (const b of backups) {
    if (b.hasCheckpoint) break;
    if (!b.chainRequested) break;
    n++;
  }
  return n;
}

// A schedule that should have fired this long ago is not merely late — either
// the service was down or the run is wedged.
const OVERDUE_GRACE_MS = 2 * 60 * 60_000;

/**
 * Everything about backups the operator would want to be told without going
 * looking. Backups that quietly stop working are the classic disaster, and
 * before this the only signal a scheduled run had failed was a line in
 * journalctl.
 */
export async function getBackupAlerts(): Promise<BackupAlert[]> {
  const alerts: BackupAlert[] = [];
  const everyVm = (kind: BackupAlert['kind'], message: string) => alerts.push({ vmUuid: null, vmName: 'All VMs', severity: 'error', kind, message });

  // The scheduler reads them for itself and does nothing without them.
  await readSchedules().catch((err: unknown) => everyVm('schedules-unreadable', `No scheduled backup runs until this is put right. ${failureOf(err).error}`));
  const health = await folderHealth(backupFolder());
  if (health.words) everyVm('folder-unavailable', `No backup can be taken until this is put right. ${health.words}`);
  const all = canRead(health)
    ? await readAllBackups()
    : Object.values(await readSchedulesForDisplay()).map((schedule) => ({ summary: { vmUuid: schedule.vmUuid, vmName: schedule.vmName, schedule }, backups: [], unusable: [] }));

  for (const { summary: { vmUuid, vmName, schedule }, backups, unusable } of all) {
    const say = (severity: BackupAlert['severity'], kind: BackupAlert['kind'], message: string) => alerts.push({ vmUuid, vmName, severity, kind, message });

    if (schedule?.lastRunStatus === 'error') {
      say('error', 'schedule-failed', `The last scheduled backup failed: ${schedule.lastError ?? 'no detail recorded'}`);
    }
    if (schedule?.enabled && schedule.nextRunAt) {
      const due = new Date(schedule.nextRunAt).getTime();
      if (Number.isFinite(due) && Date.now() - due > OVERDUE_GRACE_MS) {
        say('warning', 'schedule-overdue', `A scheduled backup was due ${new Date(due).toISOString()} and has not run`);
      }
    }

    // A schedule set to incremental that keeps producing checkpoint-less fulls
    // is the failure this product used to hide completely: every run still
    // succeeds, so lastRunStatus stays 'success', the banner still says
    // "Incremental", and the only trace is a note buried in one backup's row.
    if (schedule?.mode === 'incremental') {
      const degraded = countConsecutiveNonChainingFulls(backups);
      if (degraded >= DEGRADED_RUN_ALERT_THRESHOLD) {
        // Specifically the degradation note, not simply the last one — the copy
        // tiers push their own notes afterwards, so quoting the tail could
        // attach an unrelated consistency warning to this sentence.
        const why = backups[0]?.notes?.find((n) => n.startsWith('Took a full backup -'));
        say('warning', 'incremental-degraded',
          `This VM is scheduled for incremental backups, but the last ${degraded} runs each took a full backup `
          + 'and recorded no checkpoint, so the next one cannot be incremental either'
          + (why ? `: ${why}` : '.'));
      }
    }

    if (unusable.length > 0) {
      // Retention refuses to prune anything at all while a manifest is
      // unreadable, so if that is what we are looking at, this alert is the
      // only place the operator will ever learn that expiry has stopped — and
      // which directory to look at to unblock it.
      const unreadable = unusable.filter((u) => u.why === 'unreadable');
      say('warning', 'orphaned-data', unreadable.length > 0
        ? `${plural(unreadable.length, 'backup manifest')} cannot be read `
          + `(${unreadable.map((u) => u.id).join(', ')}), so retention has stopped removing expired backups for `
          + `this VM until ${unreadable.length === 1 ? 'that directory is' : 'those directories are'} repaired or deleted`
        : `${plural(unusable.length, 'backup directory', 'backup directories')} `
          + `${unusable.length === 1 ? 'holds' : 'hold'} ${formatBytes(unusable.reduce((sum, u) => sum + u.sizeBytes, 0))} that no backup can use, `
          + `left behind by ${unusable.length === 1 ? 'an interrupted run' : 'interrupted runs'}. `
          + `${unusable.length === 1 ? 'It is' : 'They are'} deleted by ${unusable.length === 1 ? 'itself' : 'themselves'} a day or so later.`);
    }

    const broken = backups.filter((b) => b.chainBroken);
    if (broken.length > 0) say('error', 'chain-broken', `${broken.length} backup(s) cannot be restored because a backup they build on is missing`);
    for (const { createdAt, lastVerify } of backups) {
      if (lastVerify && !lastVerify.ok) say('error', 'verify-failed', `Verification failed for the backup of ${new Date(createdAt).toISOString()}: ${lastVerify.summary}`);
    }
  }
  // Alerts quote stored text (a schedule's last error, a verify summary) that versions before
  // 2.13.2 wrote with long dashes.
  return alerts.map((a) => ({ ...a, message: plainDashes(a.message) }));
}

// ─── Retention ────────────────────────────────────────────────────────────────

type Aged = Pick<BackupEntry, 'id' | 'createdAt' | 'retentionDays' | 'triggerType' | 'parentBackupId' | 'chainBroken' | 'lastVerify'>;

/** Which of a VM's backups have had their time. `schedule` is null once it has none. */
export function expiredBackups(
  backups: readonly Aged[],
  { now, globalDays, schedule, vmExists }: { now: number; globalDays: number; schedule: Pick<BackupSchedule, 'retentionDays'> | null; vmExists: boolean },
): string[] {
  // Each one's own number of days counts. One made with none, to be kept for good, goes by what is set
  // now. A schedule that is gone, as it is once its VM is deleted, can't change its mind about that.
  const daysFor = (b: Aged): number => {
    if (b.retentionDays > 0) return b.retentionDays;
    if (schedule) return schedule.retentionDays ?? globalDays;
    return b.triggerType === 'scheduled' ? 0 : globalDays;
  };
  const byId = new Map(backups.map((b) => [b.id, b]));
  const isGood = (b: Aged): boolean => {
    if (b.chainBroken) return false;
    // Verifying one checks all that it is built on.
    if (b.lastVerify) return b.lastVerify.ok;
    const parent = byId.get(b.parentBackupId ?? '');
    return !parent || isGood(parent);
  };
  // While its backups fail, or if it was only ever backed up by hand, a VM's newest good one is all there is.
  const newest = vmExists ? backups.filter(isGood).reduce<Aged | undefined>((a, b) => (a && a.createdAt >= b.createdAt ? a : b), undefined) : undefined;
  const expired = (b: Aged): boolean => b !== newest && daysFor(b) > 0 && new Date(b.createdAt).getTime() < now - daysFor(b) * 24 * 60 * 60_000;

  // Only what nothing else is built on, again and again: with one gone, what it was built on may be next.
  const gone: string[] = [];
  for (let left = [...backups]; ;) {
    const under = new Set(left.map((b) => b.parentBackupId));
    const next = left.filter((b) => !under.has(b.id) && expired(b));
    if (next.length === 0) return gone;
    gone.push(...next.map((b) => b.id));
    left = left.filter((b) => !next.includes(b));
  }
}

async function applyRetention(vmUuid: string): Promise<void> {
  // What is being read can stand on what has expired. The next pass has it.
  if (beingRead.has(vmUuid)) return;
  // An unreadable manifest is indistinguishable from a backup that does not
  // exist, and `expiredBackups` reads absence as "nothing depends on this".
  // One transient EIO on an incremental's manifest would make its parent look
  // like a childless leaf, delete it, and cascade down the chain — leaving
  // every backup above permanently unrestorable. Refuse to prune at all until
  // the whole picture is readable.
  // One scan, reused below — the pass used to walk the whole backup tree twice.
  const scan = await scanManifests(vmUuid);
  const unreadable = scan.unusable.filter((u) => u.why === 'unreadable');
  if (unreadable.length > 0) {
    // Surfaced to the operator by the 'orphaned-data' alert, which names the
    // same directories and says retention has stopped — this is not the only
    // trace.
    throw new Error(
      `Refusing to apply retention to ${vmUuid}: ${unreadable.length} backup manifest(s) could not be read `
      + `(${unreadable.map((u) => `${u.id}: ${u.detail ?? 'no detail'}`).join('; ')})`,
    );
  }

  // Deliberately strict: a corrupt schedule store must abort the pass rather
  // than silently fall back to the global retention and delete backups the
  // operator had asked to keep for longer.
  const settings = await getUserSettings();
  const schedule = (await readSchedules())[vmUuid] ?? null;
  // libvirt not answering doesn't make it gone.
  const vmExists = await findVm(vmUuid).then((vm) => vm !== null, () => true);
  // When another host's go is for that host to say: it may keep them longer, and it knows which is the
  // last good one of a VM it still has.
  if (!vmExists && otherHostOf(scan.manifests)) return;
  const ids = expiredBackups(await buildBackupEntries(vmUuid, scan.manifests), {
    now: Date.now(),
    globalDays: settings.backup.retentionDays,
    schedule,
    vmExists,
  });
  for (const id of ids) {
    await removeBackupFiles(vmUuid, id);
    await dropCheckpointFor(vmUuid, id);
  }
  if (ids.length > 0) {
    await appendLog({
      type: 'backup.sweep',
      subject: scan.manifests.find((m) => ids.includes(m.id))?.vmName ?? vmUuid,
      subjectUuid: vmUuid,
      status: 'success',
      output: `Deleted ${plural(ids.length, 'backup')} past the days ${ids.length === 1 ? 'it was' : 'they were'} to be kept: ${ids.join(', ')}`,
    });
  }
}

export async function applyRetentionAll(): Promise<void> {
  for (const vmUuid of await vmsWithBackups()) {
    // A backup being taken may be building on one that has expired, and does this itself once it is done.
    if (backupsInProgress.has(vmUuid)) continue;
    await applyRetention(vmUuid).catch((err: unknown) => {
      console.warn(`[backup] Retention pass failed for ${vmUuid}: ${failureOf(err).error}`);
    });
    await sweepAbandonedBackupDirs(vmUuid).catch((err: unknown) => {
      console.warn(`[backup] Abandoned-directory sweep failed for ${vmUuid}: ${failureOf(err).error}`);
    });
  }
}

// A backup run that the backend dies in the middle of — a restart, a
// self-upgrade, an OOM kill — never reaches its own cleanup, so the directory
// and its part-written multi-GB image stay on disk forever. Nothing listed
// them, so their bytes were missing from every total the product showed while
// still filling the volume.
//
// Generous, because deleting a *live* backup's directory would be far worse
// than leaving a stale one: 24 hours without a byte written is well past
// anything that could still be running, and a VM with a backup in flight is
// skipped outright.
const ABANDONED_BACKUP_AGE_MS = 24 * 60 * 60_000;

async function sweepAbandonedBackupDirs(vmUuid: string): Promise<void> {

  const cutoff = Date.now() - ABANDONED_BACKUP_AGE_MS;
  const swept: string[] = [];
  for (const dir of (await scanManifests(vmUuid)).unusable) {
    // Only ever the never-finished ones. A directory marked `.complete` whose
    // manifest merely failed to read may be a perfectly good backup behind a
    // transient I/O error, and is left for the operator to decide about.
    if (dir.why !== 'incomplete') continue;
    if (dir.mtimeMs === 0 || dir.mtimeMs > cutoff) continue;
    await removeBackupFiles(vmUuid, dir.id);
    swept.push(dir.id);
  }

  if (swept.length > 0) {
    const vmName = await findVm(vmUuid).then((i) => i?.name ?? vmUuid, () => vmUuid);
    await appendLog({
      type: 'backup.sweep',
      subject: vmName,
      subjectUuid: vmUuid,
      status: 'success',
      output: `Removed ${plural(swept.length, 'abandoned backup directory', 'abandoned backup directories')} `
        + `left by an interrupted run: ${swept.join(', ')}`,
    });
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Byte count for alert copy. Binary maths with decimal labels, deliberately —
 * it matches the frontend's own formatBytes exactly, and an alert reading
 * "37.4 GiB" beside a tile reading "37.4 GB" for the same directory invites the
 * operator to think they are two different things.
 */
function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`;
}

/** "1 backup directory" / "3 backup directories" — no "(ies)" in operator copy. */
function plural(n: number, singular: string, pluralForm = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : pluralForm}`;
}

/**
 * The most recent mtime of a directory or anything directly inside it.
 *
 * `stat(dir).mtimeMs` alone is not a liveness signal: it only moves when an
 * entry is created, renamed or removed. A push-mode backup creates every target
 * image up front and then has qemu write into those existing files for as long
 * as the copy takes, so the directory looks frozen at job start throughout.
 * Returns 0 when nothing can be stat'd, which every caller treats as "unknown,
 * do not act".
 */
async function newestMtimeMs(dir: string): Promise<number> {
  let newest = 0;
  try {
    newest = (await fs.stat(dir)).mtimeMs;
  } catch {
    return 0;
  }
  try {
    for (const entry of await fs.readdir(dir)) {
      const stat = await fs.stat(path.join(dir, entry)).catch(() => null);
      if (stat && stat.mtimeMs > newest) newest = stat.mtimeMs;
    }
  } catch { /* the directory stat above is enough to go on */ }
  return newest;
}

async function dirSizeBytes(dir: string): Promise<number> {
  let total = 0;
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile()) {
        const stat = await fs.stat(path.join(dir, entry.name));
        total += stat.size;
      }
    }
  } catch { /* ignore */ }
  return total;
}

export function computeNextRunAt(schedule: BackupSchedule): Date {
  const now = new Date();
  const next = new Date(now);
  next.setSeconds(0, 0);

  switch (schedule.frequency) {
    case 'hourly':
      next.setMinutes(schedule.minute);
      if (next <= now) next.setHours(next.getHours() + 1);
      break;
    case 'daily':
      next.setHours(schedule.hour, schedule.minute);
      if (next <= now) next.setDate(next.getDate() + 1);
      break;
    case 'weekly': {
      const dayDiff = (schedule.dayOfWeek - now.getDay() + 7) % 7;
      next.setHours(schedule.hour, schedule.minute);
      if (dayDiff === 0 && next <= now) {
        next.setDate(next.getDate() + 7);
      } else {
        next.setDate(next.getDate() + dayDiff);
      }
      break;
    }
    case 'monthly': {
      next.setDate(schedule.dayOfMonth);
      next.setHours(schedule.hour, schedule.minute);
      if (next <= now) {
        next.setMonth(next.getMonth() + 1);
      }
      break;
    }
    default:
      // A schedule persisted by an older (or tampered) build could carry a
      // frequency we no longer understand. Falling through would return "now",
      // which the scheduler reads as permanently due and re-fires every tick.
      throw new Error(`Unknown backup frequency: ${String(schedule.frequency)}`);
  }
  return next;
}
