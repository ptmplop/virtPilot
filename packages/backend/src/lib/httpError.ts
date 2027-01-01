// One place that turns a failure into an answer a person can act on: the right
// status, and what went wrong in words. Never the command line it came from,
// and never "Error: " in front.

import type { Response } from 'express';
import { ValidationError } from './validate.js';
import { translatePassthroughError, virshMessage } from './passthroughErrors.js';
import { closedInWords, explainStorageFailure } from './storageErrors.js';

/** A refusal worded for the person who asked, with the status it deserves. */
export class HttpError extends Error {
  /** `cause` is what it was worded from. It goes in the log and nowhere else. */
  constructor(readonly status: number, message: string, readonly cause?: unknown) {
    super(message);
    this.name = 'HttpError';
  }
}

/**
 * A refusal because the storage something is on can't be reached or written to right now. The page
 * tells it apart from every other one: what is there can't be deleted, but it can be forgotten.
 */
export class StorageAway extends HttpError {
  constructor(message: string) {
    super(503, message);
    this.name = 'StorageAway';
  }
}

/**
 * A refusal that whoever asked may know better than. The page offers to do it all the same: this
 * very request with `anyway=true` goes ahead.
 */
export class UnlessAnyway extends HttpError {
  constructor(message: string) {
    super(409, message);
    this.name = 'UnlessAnyway';
  }
}

/**
 * An image that neither VirtPilot nor QEMU's user may open: root's alone while its VM is off, as other
 * tools leave them, somebody else's, or where this service is kept out. No fault of the image's, as
 * libvirt is root and opens it to the VM. Not an HttpError, because what takes a 409 for an image that
 * is gone must not take this for one.
 */
export class ImageClosed extends Error {
  readonly status = 409;
  constructor(readonly file: string, readonly cause?: unknown) {
    super(closedInWords(file));
    this.name = 'ImageClosed';
  }
}

/** For what goes on without having looked into an image, where libvirt can be left to see to that. */
export const ifClosed = <T>(instead: T) => (err: unknown): T => {
  if (err instanceof ImageClosed) return instead;
  throw err;
};

export const badRequest = (message: string): HttpError => new HttpError(400, message);
export const notFound = (message: string): HttpError => new HttpError(404, message);
export const conflict = (message: string, cause?: unknown): HttpError => new HttpError(409, message, cause);

// What libvirt says about a request that was simply made at the wrong moment, or
// about something that isn't there. These are the caller's to put right, so they
// are 4xx, and libvirt's own phrasing ("Requested operation is not valid") adds
// nothing.
const KNOWN: ReadonlyArray<readonly [RegExp, number, string]> = [
  [/failed to get domain|domain not found|no domain with matching (?:name|uuid|id)/i, 404, 'VM not found'],
  [/domain is already (?:active|running)/i, 409, 'The VM is already running.'],
  [/domain is not (?:running|active)/i, 409, 'The VM is not running.'],
  // Two requests for one name, both past the check that comes before an hours-long copy.
  [/domain '[^']*' (?:already exists|is already defined) with uuid/i, 409, 'A VM with that name already exists.'],
  [/no interface with mac address/i, 404, 'The VM has no NIC with that MAC address.'],
  [/doesn'?t have media/i, 409, 'There is no disc in that drive.'],
  [/domain snapshot not found|no domain snapshot with matching name/i, 404, 'Snapshot not found'],
  // Killing a process that waits for a disk takes effect when the disk answers.
  [/failed to terminate process \d+ with SIG(?:KILL|TERM)/i, 409, 'Its process is waiting for a disk that does not answer, and ends as soon as that storage is back.'],
  [/already in the process of unplug/i, 409, 'The guest has been asked to let go of this already, and has not yet.'],
  [/disk '\w+' already in active block job|has an? active block job|block copy still active|already active block job/i, 409, 'Something is still copying one of this VM\'s disks. Wait for it to finish, or stop the VM, and try again.'],
  [/cannot acquire state change lock/i, 409, 'libvirt is still busy with something else this VM was asked to do. Try again in a moment.'],
  // install.sh and update.sh raise it (raise_aio_limit). Something else on the host may use it up, or set it lower.
  [/failed to create linux AIO context/i, 409, 'This host is at its limit for asynchronous disk I/O, and every running VM takes a part of it, so no other VM can start. Raise it: sudo sysctl -w fs.aio-max-nr=1048576'],
  [/missing or broken bitmap/i, 409, 'The record of what has changed since the last backup is incomplete. A power cut can do that, and so can deleting a snapshot with the VM off.'],
  [/cannot perform block operations while checkpoint exists/i, 409, 'Another program has backup checkpoints of this VM, and libvirt can\'t do this to a stopped VM that has any. Start the VM first.'],
  [/device has active dirty bitmaps/i, 409, 'Another program keeps track of changes in this VM\'s disk for its backups, and QEMU can\'t go back to a snapshot in it until that stops.'],
  [/(?:tray|cdrom|device).*(?:is locked|not open)|disk tray to be opened/i, 409, 'The guest is using the disc in this drive. Unmount or eject it in the guest first.'],
];

interface RanCommand { cmd?: unknown; stdout?: unknown; stderr?: unknown; killed?: unknown; code?: unknown }
interface FsError { code?: unknown; path?: unknown; dest?: unknown }

const FULL: ReadonlySet<unknown> = new Set(['ENOSPC', 'EDQUOT']);

// SQLite says neither which file it means nor what to do about it.
function databaseFailure(err: Error & { code?: unknown }): { status: number; error: string } | null {
  if (typeof err.code !== 'string' || !err.code.startsWith('SQLITE_')) return null;
  if (err.code === 'SQLITE_FULL') return { status: 507, error: 'There is no space left on the disk that holds VirtPilot\'s own database.' };
  const damaged = /^SQLITE_(?:NOTADB|CORRUPT)/.test(err.code)
    ? ' To begin a new one, move virtpilot.db out of VirtPilot\'s data folder and restart VirtPilot. Storage directories other than the first then have to be added again.'
    : '';
  return { status: 500, error: `VirtPilot's own database, virtpilot.db, can't be used: ${err.message}.${damaged}` };
}

function fileSystemWords(err: Error & FsError): string | null {
  // Of a file on its way in only the folder means anything to anybody.
  const where = (typeof err.path === 'string' ? err.path : typeof err.dest === 'string' ? err.dest : null)?.replace(/\/\.vp-incoming-[^/]*$/, '') ?? null;
  switch (err.code) {
    case 'ENOSPC': return `There is no space left on the disk${where ? ` that holds ${where}` : ''}.`;
    case 'EDQUOT': return `The disk quota is used up${where ? ` for ${where}` : ''}.`;
    case 'EACCES':
    case 'EPERM': return where ? `VirtPilot's service user is not allowed to use ${where}.` : null;
    case 'EROFS': return where ? `${where} is on a read-only file system.` : null;
    case 'EIO': return `The disk${where ? ` that holds ${where}` : ''} answered with an I/O error.`;
    case 'ESTALE': return where ? `${where} is on a network share whose server has changed. Mount it again.` : null;
    default: return null;
  }
}

export function failureOf(err: unknown): { status: number; error: string } {
  if (err instanceof ValidationError) return { status: 400, error: err.message };
  const status = (err as { status?: unknown } | null)?.status;
  if (err instanceof Error && typeof status === 'number' && status >= 400 && status <= 599) {
    return { status, error: err.message };
  }
  const database = err instanceof Error ? databaseFailure(err) : null;
  if (database) return database;

  const ran = (err ?? {}) as RanCommand;
  if (ran.killed === true && typeof ran.cmd === 'string') {
    const tool = /\bvirsh\b/.test(ran.cmd) ? 'libvirt' : /\bqemu-img\b/.test(ran.cmd) ? 'qemu-img' : 'The command';
    return { status: 500, error: `${tool} did not finish in time.` };
  }

  // Without a word on stderr, the message is the command line and nothing else.
  const raw = typeof ran.cmd === 'string'
    ? String(ran.stderr ?? '').trim() || String(ran.stdout ?? '').trim().split('\n').pop() || 'It failed without saying why.'
    : err instanceof Error ? err.message : String(err);
  for (const [says, code, words] of KNOWN) {
    if (says.test(raw)) return { status: code, error: words };
  }
  const storage = explainStorageFailure(raw);
  if (storage) return { status: 409, error: storage };
  if (err instanceof Error) {
    const words = fileSystemWords(err as Error & FsError);
    if (words) return { status: FULL.has((err as FsError).code) ? 507 : 500, error: words };
  }
  if (/no space left on device|disk quota exceeded/i.test(raw)) return { status: 507, error: 'There is no space left on the disk it was being written to.' };
  const words = translatePassthroughError(raw) ?? virshMessage(raw);
  return { status: 500, error: words.replace(/^(?:Error|Command failed|qemu-img):\s*/, '') };
}

/** What went wrong for the activity log: the same words, and under them the command it came from and all it said. */
export function failureForLog(err: unknown): string {
  const source = (err instanceof HttpError || err instanceof ImageClosed) && err.cause !== undefined ? err.cause : err;
  const { cmd, stderr } = (source ?? {}) as RanCommand;
  const said = String(stderr ?? '').trim();
  return typeof cmd === 'string' && said ? `${failureOf(err).error}\n\n$ ${cmd}\n${said}` : failureOf(err).error;
}

/** Answers a request with what went wrong. */
export function sendFailure(res: Response, err: unknown): void {
  const { status, error } = failureOf(err);
  res.status(status).json({
    error,
    ...(err instanceof StorageAway ? { storageAway: true } : {}),
    ...(err instanceof UnlessAnyway ? { anyway: true } : {}),
  });
}
