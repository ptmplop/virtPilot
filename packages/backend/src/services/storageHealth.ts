// Whether a folder is really there: its volume mounted, and answering.
//
// A folder on a SAN or NAS fails in two ways a local one can't. If its volume
// isn't mounted, the path is still there, as an empty folder on the disk
// underneath: everything in it looks deleted, and anything written lands on the
// wrong disk. If the server behind it has gone, every call that touches it
// waits, and it takes only a few of those to stop this whole process, as they
// each hold one of its threads. A disk that comes from a SAN waits too, and when
// that is given up on, Linux shuts its file system down: what was mounted stays
// mounted, and everything done with it fails until it is mounted afresh.
//
// So nothing reads, writes or lists such a folder without asking here first.
// The mount list is the kernel's own and never waits. Whether the volume
// answers is found out by another process, which can be given up on.

import fs from 'fs/promises';
import path from 'path';
import { config } from '../config.js';
import { failureOf, StorageAway } from '../lib/httpError.js';
import { askedAs, deepestHolding, isNfs, mountOf, readFstab, readMounts, type Mount } from '../lib/mountInfo.js';
import { isForAPage } from '../lib/page.js';
import { getDb } from './db.js';
import { asRoot, run } from './safeExec.js';
import type { TraceEntry } from './traceService.js';

export type FolderState = 'ok' | 'read-only' | 'not-mounted' | 'not-answering' | 'failed' | 'missing';

export interface FolderHealth {
  state: FolderState;
  /** What is wrong, for the person reading the page. Null when nothing is. */
  words: string | null;
  totalBytes: number;
  freeBytes: number;
}

export interface Folder {
  /** How a sentence names it: `"SAN"`, or `The backup folder`. */
  label: string;
  path: string;
  /** The folder it is made in when it isn't there yet. With none, not being there is a fault. */
  madeIn?: string;
}

export const backupFolder = (): Folder => ({ label: 'The backup folder', path: config.backupRoot, madeIn: path.dirname(config.backupRoot) });

// ─── Which mount a folder belongs on ─────────────────────────────────────────

function recordedMount(folder: string): string | null {
  const row = getDb().prepare('SELECT mount_point FROM known_mounts WHERE path = ?').get(folder) as { mount_point: string } | undefined;
  return row?.mount_point ?? null;
}

function recordMount(folder: string, mountPoint: string): void {
  getDb().prepare('INSERT OR REPLACE INTO known_mounts (path, mount_point) VALUES (?, ?)').run(folder, mountPoint);
}

/** Forget where a folder and what is in it were mounted, as it is no longer VirtPilot's. */
export function forgetMounts(folder: string): void {
  const { db, under } = { db: getDb(), under: `${folder}/` };
  db.prepare('DELETE FROM known_mounts WHERE path = ? OR substr(path, 1, ?) = ?').run(folder, under.length, under);
}

/** Take a folder as it is, with nothing mounted on it: its files were moved to the disk underneath on purpose. */
export function useWithoutMount(folder: string): void {
  recordMount(folder, '/');
}

// The deepest mount it has been seen on. A folder registered before its volume was mounted
// is on the root disk at first, and on the volume from then on.
async function learnMount(folder: string, mounts: readonly Mount[], recorded: string | null): Promise<void> {
  const mount = mountOf(mounts, await fs.realpath(folder));
  if (!mount || mount.mountPoint === '/' || mount.mountPoint.length <= (recorded?.length ?? 0)) return;
  recordMount(folder, mount.mountPoint);
}

/** Where it should be mounted, from what has been seen or, before that, what the host says it always mounts. Null: nowhere in particular. */
function expectedMount(folder: string): string | null {
  const expected = recordedMount(folder) ?? deepestHolding(readFstab(), folder);
  return expected === '/' ? null : expected;
}

/**
 * What is mounted, once a path is where it belongs: an automounter takes off what nobody has used for a while,
 * and puts it back for whoever does. Asked for in another process, as that waits for a server too.
 */
async function mountsFor(wanted: string): Promise<Mount[]> {
  const mounts = readMounts();
  const on = mountOf(mounts, wanted);
  if (on?.fsType !== 'autofs') return mounts;
  await answerOf({ ...on, mountPoint: wanted }, 'share', wanted, false);
  return readMounts();
}

const notMounted = (what: string, where: string, on: Mount | null): string => (on?.fsType === 'autofs'
  ? `${what} is not mounted (${where}). The host mounts it when it is used, and that failed. Check that the storage server is up and that this host can reach it.`
  : `${what} is not mounted (${where}). Mount it on the host and try again.`);

// ─── Whether it answers ──────────────────────────────────────────────────────

/** How long a page waits. A healthy one answers in milliseconds, a very busy share within a second or two, and a disk that others are writing to as fast as it goes within a few. */
const PAGE_WAITS_MS = { share: 4_000, disk: 10_000 };
/** How long anything else does: disks that went to sleep, in this host or in a NAS, take a while to spin up. */
const WORK_WAITS_MS = 30_000;
/** One page asks several times over. */
const FRESH_MS = 2_000;

export interface Answer {
  /** 'stale': the server is there but no longer knows what was mounted from it. 'broken': Linux has shut the file system down. */
  state: 'ok' | 'silent' | 'stale' | 'broken';
  totalBytes: number;
  freeBytes: number;
}

// A disk is made to answer by reading the start of some file on it past the kernel's cache. Given the
// mount point, what kind it is, and a folder that VirtPilot is sure to be let into, if there is one.
const ASK = `exec 2>&1
stat -f -c '%S %b %a' -- "$1" || exit 0
[ "$2" = disk ] || exit 0
file=$(find "$3" "$1" -maxdepth 4 -xdev -type f -size +0 -readable -print -quit)
[ -z "$file" ] || dd if="$file" of=/dev/null bs=4096 count=1 iflag=direct status=none
exit 0`;

/** What came of asking, from everything that was said. A file that can't be read is one bad spot, but on a file system that was shut down none can even be opened. */
export function readAnswer(said: string): Answer {
  const [, blockSize, blocks, free] = said.match(/^(\d+) (\d+) (\d+)$/m)?.map(Number) ?? [];
  const figures = { totalBytes: (blockSize ?? 0) * (blocks ?? 0), freeBytes: (blockSize ?? 0) * (free ?? 0) };
  if (/stale file handle/i.test(said)) return { state: 'stale', totalBytes: 0, freeBytes: 0 };
  if (said.split('\n').some((line) => /input\/output error/i.test(line) && !/^dd: error reading/.test(line))) return { state: 'broken', ...figures };
  return { state: blockSize === undefined ? 'silent' : 'ok', ...figures };
}

interface Question {
  at: number;
  answered: Promise<unknown>;
  /** Once a page would have given up on it. */
  overdue: Promise<unknown>;
}

const answers = new Map<string, Answer & { at: number }>();
// One question at a time per mount, however many ask: each may hold a process for as long as the server is away.
const asking = new Map<string, Question>();

function ask({ mountPoint }: Mount, as: 'share' | 'disk', folder: string): Question {
  const existing = asking.get(mountPoint);
  if (existing) return existing;
  const say = (said: string) => answers.set(mountPoint, { ...readAnswer(said), at: Date.now() });
  let timer: NodeJS.Timeout;
  const overdue = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      say('');
      resolve();
    }, PAGE_WAITS_MS[as]);
  });
  const answered = run('sh', ['-c', ASK, 'sh', mountPoint, as, folder], { timeout: 2 * WORK_WAITS_MS })
    .then(say, () => say(''))
    .finally(() => {
      clearTimeout(timer);
      asking.delete(mountPoint);
    });
  const question = { at: Date.now(), answered, overdue };
  asking.set(mountPoint, question);
  return question;
}

/** Settles when the promise does, or once the time is up. */
async function atMost(ms: number, done: Promise<unknown>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([done, new Promise((resolve) => { timer = setTimeout(resolve, Math.max(0, ms)); })]);
  clearTimeout(timer);
}

/**
 * A page takes the last answer if that was silence, and leaves finding out whether it is over to
 * the background: it asks again in a few seconds anyway. Where an automounter has taken off what
 * answered a moment ago, `isOn` is false and it is asked again, as that is what has it mounted.
 */
async function answerOf(mount: Mount, as: 'share' | 'disk', folder: string, isOn = true): Promise<Answer> {
  const hurried = isForAPage();
  const known = answers.get(mount.mountPoint);
  if (known && Date.now() - known.at < FRESH_MS && (known.state === 'ok' ? isOn : hurried || known.state !== 'silent')) return known;
  const question = ask(mount, as, folder);
  if (hurried) {
    if (known && known.state !== 'ok') return known;
    await Promise.race([question.answered, question.overdue]);
  } else {
    await atMost(question.at + WORK_WAITS_MS - Date.now(), question.answered);
  }
  return answers.get(mount.mountPoint)!;
}

function whatIsWrong(what: string, mount: Mount, as: 'share' | 'disk', { state }: Answer): string {
  const where = `(${mount.source} on ${mount.mountPoint})`;
  if (state === 'stale') return `${what} is a share its server no longer knows ${where}. Unmount it and mount it again on the host.`;
  if (state === 'broken') {
    return `${what} can't be used, as Linux shut it down after a disk error ${where}. Check the disk and the connection to it. Then stop the VMs that use it, unmount it, and mount it again on the host.`;
  }
  return `${what} is not answering ${where}. ${as === 'share' ? 'Check that the storage server is up and that this host can reach it.' : 'Check the disk, or the storage server it comes from.'}`;
}

// ─── Health of a folder ──────────────────────────────────────────────────────

const noFigures = { totalBytes: 0, freeBytes: 0 };

export async function folderHealth(folder: Folder): Promise<FolderHealth> {
  const expected = expectedMount(folder.path);
  const mounts = await mountsFor(expected ?? folder.path);
  const on = mountOf(mounts, folder.path);
  const there = [...mounts].reverse().find((m) => m.mountPoint === expected);
  const mount = expected && there?.fsType !== 'autofs' ? there ?? null : on;
  if ((expected && !mount) || mount?.fsType === 'autofs') {
    return { ...noFigures, state: 'not-mounted', words: notMounted(folder.label, expected ?? folder.path, mountOf(mounts, expected ?? folder.path)) };
  }

  let figures: { totalBytes: number; freeBytes: number };
  try {
    const as = mount && askedAs(mount);
    if (mount && as) {
      const answer = await answerOf(mount, as, folder.path);
      if (answer.state !== 'ok') return { ...noFigures, state: answer.state === 'broken' ? 'failed' : 'not-answering', words: whatIsWrong(folder.label, mount, as, answer) };
      await fs.access(folder.path);
      figures = answer;
    } else {
      const stats = await fs.statfs(folder.path);
      figures = { totalBytes: stats.blocks * stats.bsize, freeBytes: stats.bavail * stats.bsize };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      return { ...noFigures, state: 'not-answering', words: `${folder.label} could not be read. ${failureOf(err).error}` };
    }
    if (folder.madeIn) return folderHealth({ label: folder.label, path: folder.madeIn });
    return { ...noFigures, state: 'missing', words: `${folder.label} is not there any more: ${folder.path} does not exist on the host.` };
  }

  await learnMount(folder.path, mounts, recordedMount(folder.path)).catch(() => { /* asked again next time */ });
  const { totalBytes, freeBytes } = figures;
  if (mount?.readOnly) {
    return {
      totalBytes, freeBytes,
      state: 'read-only',
      words: `${folder.label} is mounted read-only (${mount.mountPoint}), so nothing can be written to it. Linux does this by itself after a disk error.`,
    };
  }
  return { totalBytes, freeBytes, state: 'ok', words: null };
}

export const canRead = (health: FolderHealth): boolean => health.state === 'ok' || health.state === 'read-only';

/** Refuses, in words, what would read from (or, unless told otherwise, write to) a folder that isn't there for it. */
export async function assertFolderReady(folder: Folder, opts: { toRead?: boolean } = {}): Promise<void> {
  const health = await folderHealth(folder);
  if (health.words && !(opts.toRead && canRead(health))) throw new StorageAway(health.words);
}

/** Refuses to open a file whose file system isn't answering, whether or not it is in a folder VirtPilot knows. */
export async function assertFileAnswers(file: string): Promise<void> {
  const folder = path.dirname(file);
  const mount = mountOf(await mountsFor(folder), file);
  if (mount?.fsType === 'autofs') throw new StorageAway(notMounted(`The storage that holds ${file}`, folder, mount));
  const as = mount && askedAs(mount);
  if (!mount || !as) return;
  const answer = await answerOf(mount, as, folder);
  if (answer.state !== 'ok') throw new StorageAway(whatIsWrong(`The storage that holds ${file}`, mount, as, answer));
}

// ─── Modes ───────────────────────────────────────────────────────────────────

/**
 * What a VM's folder and disk have to allow.
 *
 * Everywhere else the group does it: qemu's user is in VirtPilot's. NFS turns root into nobody
 * unless told not to, and libvirt, which is root, has to walk to a disk and read its first bytes
 * before qemu can open it.
 */
export async function diskModes(folder: string): Promise<{ folder: number; file: number; onNfs: boolean }> {
  const real = await fs.realpath(folder).catch(() => path.resolve(folder));
  const onNfs = isNfs(mountOf(readMounts(), real)?.fsType);
  return onNfs ? { folder: 0o771, file: 0o664, onNfs } : { folder: 0o770, file: 0o660, onNfs };
}

/**
 * On an NFS share, lets everyone pass through the folders down to this one, as far as they are
 * VirtPilot's. Nobody else on this host could: its root is nobody there too.
 */
export async function openWayTo(folder: string): Promise<void> {
  const real = await fs.realpath(folder).catch(() => null);
  const mount = real ? mountOf(readMounts(), real) : null;
  if (!real || !mount || !isNfs(mount.fsType)) return;
  for (let at = real; at.startsWith(mount.mountPoint) && at !== '/'; at = path.dirname(at)) {
    const mode = await fs.stat(at).then((stat) => stat.mode & 0o7777, () => 0o001);
    if (!(mode & 0o001)) await fs.chmod(at, mode | 0o001).catch(() => {});
  }
}

/** Lets libvirt and qemu at a disk VirtPilot has just written. Whoever owns it already can, so a refusal here is no failure. */
export async function openToQemu(file: string): Promise<void> {
  const folder = path.dirname(file);
  const modes = await diskModes(folder);
  await openWayTo(folder);
  await fs.chmod(folder, modes.folder).catch(() => {});
  await fs.chmod(file, modes.file).catch(() => {});
}

const kept = new Set<string>();

async function changeOwner(file: string, owner: string, trace?: TraceEntry[]): Promise<void> {
  if (kept.has(file)) return;
  try {
    await asRoot('chown', ['--no-dereference', owner, '--', file], trace);
  } catch (err) {
    // It may still be readable, and what needs more says so itself. Not worth asking again.
    kept.add(file);
    console.warn(`[storage] ${file} belongs to root, and could not be given to ${owner}: ${failureOf(err).error}`);
  }
}

const isRoots = (file: string): Promise<boolean> => fs.lstat(file).then((stat) => stat.isFile() && stat.uid === 0, () => false);

/**
 * Takes a disk or a backup back from root. While a VM runs, its files belong to the user QEMU runs
 * as, and libvirt then gives them back to whoever had them, which it notes on the file. Where a file
 * system can't hold that note, and NFS can't, it gives them to root (measured on 10.0). Most shares
 * don't let root change anything, and so nothing happens there. On one that does, nobody here could
 * write to them any more. For files in folders of VirtPilot's own.
 */
export async function takeBack(file: string): Promise<void> {
  const [uid, gid] = [process.getuid?.(), process.getgid?.()];
  if (uid && gid !== undefined && await isRoots(file)) await changeOwner(file, `${uid}:${gid}`);
}

/**
 * Hands a disk that is root's to the user QEMU runs as, with that user's own group. libvirt does so each
 * time the VM starts, and gives it back when it stops (measured on 10.0). Only for a file that a VM's
 * definition names, as that is all libvirt goes by too: what an image says it is built on can be any file
 * of the host's. And only if it is root's, as anybody else would find their file taken away.
 */
export async function giveToQemu(file: string, trace?: TraceEntry[]): Promise<void> {
  if (await isRoots(file)) await changeOwner(file, 'libvirt-qemu:', trace);
}

/** Opens files to libvirt and qemu that may have been on a share since before 2.18.0, when they were only opened to VirtPilot's group. */
export async function openOnShares(files: readonly string[]): Promise<void> {
  for (const file of files) if ((await diskModes(path.dirname(file))).onNfs) await openToQemu(file);
}
