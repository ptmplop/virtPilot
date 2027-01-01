// /api/backups: taking, listing, checking and restoring backups, and their schedules.

import { Router, type Request, type RequestHandler } from 'express';
import { badRequest, failureForLog, failureOf, notFound, sendFailure } from '../lib/httpError.js';
import { plainDashes } from '../lib/plainDashes.js';
import { validateNonNegativeInt, validatePositiveInt, validateVmUuid } from '../lib/validate.js';
import {
  computeNextRunAt,
  createBackup,
  DEFAULT_FULL_EVERY,
  deleteBackup,
  deleteSchedule,
  getBackupAlerts,
  getBackupManifest,
  getBackupsInProgress,
  getIncrementalStatus,
  getSchedule,
  getScheduleForDisplay,
  isBackupId,
  listAllVmBackupSummaries,
  listBackupsForVm,
  MAX_FULL_EVERY,
  NeedsCascade,
  restoreBackup,
  updateSchedule,
  verifyBackup,
  type BackupFrequency,
  type BackupKindRequest,
  type BackupSchedule,
  type BackupScheduleMode,
} from '../services/backupService.js';
import { logged } from '../middleware/logged.js';
import { findVm } from '../services/domain.js';
import * as logService from '../services/logService.js';
import { createVmFromBackup } from '../services/vmDeriveService.js';
import * as vmMetaService from '../services/vmMetaService.js';
import { MAX_RETENTION_DAYS } from '../services/userSettingsService.js';
import { startVm } from '../services/vmService.js';

export const backupsRouter = Router();

/** Whatever comes back is the answer, and whatever is thrown says why there is none. */
function answers(work: (req: Request) => object | Promise<object>): RequestHandler {
  return async (req, res) => {
    try {
      res.json(await work(req));
    } catch (err: unknown) {
      sendFailure(res, err);
    }
  };
}

backupsRouter.param('vmUuid', (req, res, next, raw) => {
  try {
    req.params.vmUuid = validateVmUuid(raw);
    next();
  } catch {
    res.status(400).json({ error: 'Invalid VM UUID' });
  }
});
// Both become part of a path.
backupsRouter.param('backupId', (_req, res, next, raw) => {
  if (isBackupId(raw)) next();
  else res.status(400).json({ error: 'Invalid backup id' });
});

const fields = (req: Request): Record<string, unknown> => (typeof req.body === 'object' && req.body !== null ? req.body as Record<string, unknown> : {});

function oneOf<T extends string>(field: string, value: unknown, allowed: readonly T[]): T {
  if (!allowed.includes(value as T)) throw badRequest(`${field} must be one of: ${allowed.join(', ')}.`);
  return value as T;
}

function flag(field: string, value: unknown, otherwise: boolean): boolean {
  if (value === undefined) return otherwise;
  if (typeof value !== 'boolean') throw badRequest(`${field} must be true or false.`);
  return value;
}

function text(field: string, value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw badRequest(`${field} must be text.`);
  return value;
}

// ─── All of them ─────────────────────────────────────────────────────────────
// These come before /:vmUuid, which would take their names for one.

backupsRouter.get('/', answers(async () => ({ summaries: await listAllVmBackupSummaries() })));
backupsRouter.get('/running', answers(() => ({ running: getBackupsInProgress() })));
backupsRouter.get('/alerts', answers(async () => ({ alerts: await getBackupAlerts() })));

// ─── Schedules ───────────────────────────────────────────────────────────────

const FREQUENCIES: readonly BackupFrequency[] = ['hourly', 'daily', 'weekly', 'monthly'];
const MODES: readonly BackupScheduleMode[] = ['full', 'incremental'];

/** A name for a schedule to go by once its VM is gone. */
async function nameOf(vmUuid: string): Promise<string> {
  const vm = await findVm(vmUuid);
  if (!vm) throw notFound('VM not found');
  return vm.name || (await vmMetaService.getVmMeta(vmUuid).catch(() => null))?.name || vmUuid;
}

/** For the activity log: what its VM is called, or was. */
const ofVm = async (req: Request) => {
  const { vmUuid } = req.params;
  const backed = async () => (await listBackupsForVm(vmUuid)).find((b) => b.vmName)?.vmName;
  return { subject: await nameOf(vmUuid).catch(() => backed()).catch(() => undefined) ?? vmUuid, subjectUuid: vmUuid };
};

backupsRouter.get('/schedules/:vmUuid', answers(async (req) => ({ schedule: await getSchedule(req.params.vmUuid) })));

backupsRouter.put('/schedules/:vmUuid', logged('backup.schedule.set', ofVm, ({ schedule }) => {
  const { frequency, mode, enabled } = schedule as BackupSchedule;
  return `${frequency[0].toUpperCase()}${frequency.slice(1)}, ${mode}${enabled ? '' : ', switched off'}`;
}), answers(async (req) => {
  const { vmUuid } = req.params;
  const body = fields(req);
  // Refused rather than guessed at: a date worked out from any of these being wrong is due at once, and
  // again on every tick, until the disk is full.
  const asked = {
    frequency: oneOf('frequency', body.frequency, FREQUENCIES),
    ...(body.hour == null ? {} : { hour: validateNonNegativeInt(body.hour, 23, 'hour') }),
    ...(body.minute == null ? {} : { minute: validateNonNegativeInt(body.minute, 59, 'minute') }),
    ...(body.dayOfWeek == null ? {} : { dayOfWeek: validateNonNegativeInt(body.dayOfWeek, 6, 'dayOfWeek') }),
    // Not every month has a 29th.
    ...(body.dayOfMonth == null ? {} : { dayOfMonth: validatePositiveInt(body.dayOfMonth, 28, 'dayOfMonth') }),
    // Null goes by the setting for all of them, and 0 keeps them for ever.
    ...(body.retentionDays === undefined ? {} : { retentionDays: body.retentionDays === null ? null : validateNonNegativeInt(body.retentionDays, MAX_RETENTION_DAYS, 'retentionDays') }),
    ...(body.mode == null ? {} : { mode: oneOf('mode', body.mode, MODES) }),
    // A chain of thousands of incrementals is slow to restore, and one damaged link loses all after it.
    ...(body.fullEvery == null ? {} : { fullEvery: validatePositiveInt(body.fullEvery, MAX_FULL_EVERY, 'fullEvery') }),
    enabled: flag('enabled', body.enabled, true),
  };
  // Before the lock, which every schedule on the host waits for, as this asks libvirt.
  const vmName = await nameOf(vmUuid);
  return {
    schedule: await updateSchedule(vmUuid, (existing): BackupSchedule => {
      const schedule: BackupSchedule = {
        vmUuid, hour: 2, minute: 0, dayOfWeek: 1, dayOfMonth: 1, retentionDays: null, lastRunAt: null, mode: 'full', fullEvery: DEFAULT_FULL_EVERY,
        // How its last run ended stays: saving a schedule that failed doesn't mean it works now.
        ...existing,
        ...asked,
        vmName,
        nextRunAt: null,
      };
      return { ...schedule, nextRunAt: computeNextRunAt(schedule).toISOString() };
    }),
  };
}));

backupsRouter.delete('/schedules/:vmUuid', logged('backup.schedule.delete', ofVm), answers(async (req) => {
  await deleteSchedule(req.params.vmUuid);
  return { ok: true };
}));

// ─── One VM's ────────────────────────────────────────────────────────────────

const KINDS: readonly BackupKindRequest[] = ['full', 'incremental', 'auto'];

backupsRouter.get('/:vmUuid', answers(async (req) => {
  const backups = await listBackupsForVm(req.params.vmUuid);
  // Without its schedule if that can't be read: the backups still list.
  return { backups, schedule: await getScheduleForDisplay(req.params.vmUuid), incremental: await getIncrementalStatus(backups) };
}));

backupsRouter.post('/:vmUuid', answers(async (req) => {
  const { kind } = fields(req);
  const asked = kind === undefined ? 'full' : oneOf('kind', kind, KINDS);
  const schedule = await getScheduleForDisplay(req.params.vmUuid);
  return { backup: await createBackup(req.params.vmUuid, { triggerType: 'manual', kind: asked, fullEvery: schedule?.fullEvery }) };
}));

// ─── One of those ────────────────────────────────────────────────────────────

backupsRouter.get('/:vmUuid/:backupId', answers(async (req) => {
  const manifest = await getBackupManifest(req.params.vmUuid, req.params.backupId);
  if (!manifest) throw notFound('Backup not found');
  // The guest's password is for a restore, and before 2.7 it was kept as it is.
  const { password: _password, ...vmMeta } = (manifest.vmMeta ?? {}) as Record<string, unknown>;
  return { manifest: { ...manifest, vmMeta, ...(manifest.notes ? { notes: manifest.notes.map(plainDashes) } : {}) } };
}));

backupsRouter.delete('/:vmUuid/:backupId', logged('backup.delete', async (req) => ({
  ...await ofVm(req),
  output: `Backup ${req.params.backupId}${req.query.cascade === 'true' ? ', and those built on it' : ''}`,
})), async (req, res) => {
  try {
    await deleteBackup(req.params.vmUuid, req.params.backupId, { cascade: req.query.cascade === 'true' });
    res.json({ ok: true });
  } catch (err: unknown) {
    // The page offers to delete all that is built on it.
    if (err instanceof NeedsCascade) res.status(err.status).json({ error: err.message, requiresCascade: true });
    else sendFailure(res, err);
  }
});

// A check that finds something wrong did what it was asked to: the caller reads `result.ok`.
backupsRouter.post('/:vmUuid/:backupId/verify', answers(async (req) => ({ result: await verifyBackup(req.params.vmUuid, req.params.backupId) })));

backupsRouter.post('/:vmUuid/:backupId/restore', answers(async (req) => {
  const targetVmUuid = text('targetVmUuid', fields(req).targetVmUuid);
  return { ok: true, ...(await restoreBackup(req.params.vmUuid, req.params.backupId, targetVmUuid)) };
}));

// Builds the whole machine again from the definition in the backup, which brings back a VM that has been deleted.
backupsRouter.post('/:vmUuid/:backupId/restore-as-new', async (req, res) => {
  const start = Date.now();
  const { vmUuid, backupId } = req.params;
  const body = fields(req);
  const log = (status: 'success' | 'error', subject: string, subjectUuid: string, output: string) =>
    void logService.appendLog({ type: 'backup.restore.new', subject, subjectUuid, status, output, durationMs: Date.now() - start });
  try {
    const newName = text('name', body.name)?.trim();
    if (!newName) throw badRequest('name is required.');
    const startAfter = flag('start', body.start, false);
    const made = await createVmFromBackup({
      sourceVmUuid: vmUuid,
      backupId,
      newName,
      storageDirId: text('storageDirId', body.storageDirId),
      regenerateCloudInit: flag('regenerateCloudInit', body.regenerateCloudInit, true),
      password: text('password', body.password),
    });
    if (startAfter) {
      await startVm(made.uuid).catch((err: unknown) => made.warnings.push(`The VM was created but did not start: ${failureOf(err).error}`));
    }
    log('success', made.name, made.uuid, [`Rebuilt from backup ${backupId} of "${made.sourceVmName}"`, ...made.warnings, made.output].filter(Boolean).join('\n'));
    res.status(201).json({ uuid: made.uuid, name: made.name, warnings: made.warnings });
  } catch (err: unknown) {
    if (failureOf(err).status !== 400) log('error', String(body.name), vmUuid, failureForLog(err));
    sendFailure(res, err);
  }
});
