import {
  readSchedules,
  amendSchedule,
  createBackup,
  applyRetentionAll,
  computeNextRunAt,
  type BackupSchedule,
} from './backupService.js';
import { failureOf } from '../lib/httpError.js';
import { findVm } from './domain.js';
import { heldBecause } from './vmHold.js';

let schedulerTimer: ReturnType<typeof setInterval> | null = null;

// Retention and the abandoned-directory sweep used to run at startup and
// nowhere else, so a host that simply stays up never reclaimed anything a
// per-VM backup pass did not cover. Twelve hours is well inside the sweep's own
// 24-hour age threshold, and the whole pass is a few readdirs per VM.
const HOUSEKEEPING_INTERVAL_MS = 12 * 60 * 60_000;

export function startBackupScheduler(): void {
  if (schedulerTimer) return;
  const tidy = () => applyRetentionAll().catch((err: unknown) => {
    console.error(`[backup-scheduler] Housekeeping pass failed: ${failureOf(err).error}`);
  });
  void tidy();
  schedulerTimer = setInterval(tick, 60_000);
  setInterval(tidy, HOUSEKEEPING_INTERVAL_MS);
}

async function tick(): Promise<void> {
  const now = new Date();
  let schedules: Record<string, BackupSchedule>;
  try {
    schedules = await readSchedules();
  } catch {
    return; // the backup alerts say so
  }

  for (const [vmUuid, schedule] of Object.entries(schedules)) {
    if (!schedule.enabled) continue;
    if (!schedule.nextRunAt) continue;
    if (new Date(schedule.nextRunAt) > now) continue;
    // Something has its disks: a move, a restore, a backup by hand. It stays due, and is asked again in a minute.
    if (heldBecause(vmUuid, 'disks')) continue;

    // Due — run in background, don't await
    void runScheduledBackup(vmUuid, schedule).catch((err: unknown) => {
      console.error(`[backup-scheduler] ${vmUuid}: ${failureOf(err).error}`);
    });
  }
}

async function runScheduledBackup(vmUuid: string, schedule: BackupSchedule): Promise<void> {
  // Mark next run immediately to avoid double-firing. If we can't work out a
  // next run that is strictly in the future, the schedule would stay due on
  // every tick and back the VM up until the disk fills — disable it instead
  // and let the operator fix the schedule.
  let next: Date;
  try {
    next = computeNextRunAt(schedule);
  } catch (err) {
    console.error(`[backup-scheduler] Disabling unusable schedule for ${vmUuid}: ${failureOf(err).error}`);
    await amendSchedule(vmUuid, { enabled: false, nextRunAt: null });
    return;
  }
  if (next.getTime() <= Date.now()) {
    console.error(`[backup-scheduler] Disabling schedule for ${vmUuid}: next run (${next.toISOString()}) is not in the future`);
    await amendSchedule(vmUuid, { enabled: false, nextRunAt: null });
    return;
  }
  await amendSchedule(vmUuid, { lastRunAt: new Date().toISOString(), nextRunAt: next.toISOString() });

  try {
    await createBackup(vmUuid, {
      triggerType: 'scheduled',
      scheduleFrequency: schedule.frequency,
      retentionDaysOverride: schedule.retentionDays,
      // `auto` lets the engine take an incremental when the chain is healthy
      // and silently fall back to a full when it isn't — a schedule must never
      // skip a run just because an incremental wasn't possible.
      kind: schedule.mode === 'incremental' ? 'auto' : 'full',
      fullEvery: schedule.fullEvery,
    });
    await recordOutcome(vmUuid, { lastRunStatus: 'success', lastError: undefined });
  } catch (err) {
    const { error } = failureOf(err);
    console.error(`[backup-scheduler] Scheduled backup failed for ${vmUuid}: ${error}`);
    // Recorded on the schedule, not just in the log: a backup that has quietly
    // stopped working is the failure mode that matters, and nobody finds it by
    // reading journalctl.
    const isGone = await findVm(vmUuid).then((vm) => vm === null, () => false);
    await recordOutcome(vmUuid, isGone
      // Its UUID never comes back, so this would fail for ever.
      ? { lastRunStatus: 'error', lastError: 'The VM no longer exists, so its schedule was turned off.', enabled: false, nextRunAt: null }
      : { lastRunStatus: 'error', lastError: error.slice(0, 500) });
  }
}

/** On the schedule as it is by now: the run may have taken hours, and it could have been edited meanwhile. */
const recordOutcome = (vmUuid: string, outcome: Partial<BackupSchedule>): Promise<void> => amendSchedule(vmUuid, outcome).catch((err: unknown) => {
  console.error(`[backup-scheduler] Could not record the run outcome for ${vmUuid}: ${failureOf(err).error}`);
});
