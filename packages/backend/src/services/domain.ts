// The ground floor of everything that deals with a VM: whether libvirt has it,
// what state it is in, what its definition says, and saving a changed one.

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import type { Vm, VmStatus } from '../types.js';
import type { TraceEntry } from './traceService.js';
import { virsh as safeVirsh, virshBatch } from './safeExec.js';
import { otherTargets, parseDomainDisks, volumeAt, type DomainDisk } from '../lib/domainDisks.js';
import { conflict, notFound } from '../lib/httpError.js';
import { validateVmName } from '../lib/validate.js';
import { isBatchWord } from '../lib/virshBatch.js';

// Every function here takes a VM's name or its UUID, as virsh does: the pattern for a name
// allows a UUID too.

/** virsh, with what it was asked and what it said added to `trace` if there is one. */
export async function virsh(args: readonly string[], trace?: TraceEntry[], timeout = 30_000): Promise<string> {
  return safeVirsh(args, { timeout, trace });
}

/** As long as the web server waits for an answer. For what takes as long as a disk is big. */
export const ALL_DAY = 24 * 60 * 60_000;

// ─── Which VMs there are, and their state ────────────────────────────────────

export function parseStatus(state: string): VmStatus {
  const s = state.toLowerCase().trim();
  if (s === 'running') return 'running';
  if (s === 'shut off' || s === 'shut_off') return 'stopped';
  if (s === 'paused') return 'paused';
  if (s === 'crashed') return 'crashed';
  return 'unknown';
}

/** Whether QEMU has its disks open, which it does for a paused VM as much as for a running one. */
export const isLive = (status: VmStatus): boolean => status !== 'stopped';

/**
 * The two listings `virsh list` gives, joined. The table has the state and the other the UUID, and
 * a name made outside VirtPilot can have spaces, even several, which is why neither is split on
 * them and why the name is what runs up to the last gap. A VM dropped here would pass the guard
 * on deleting its network, so a listing that doesn't add up throws. With no VMs, the second prints
 * nothing at all.
 */
export function parseDomainLists(table: string | null, names: string | null): Array<{ id: string; name: string; status: VmStatus }> {
  if (table === null) throw new Error('libvirt could not list its VMs');
  const lines = table.split('\n').slice(2).map((line) => line.trim()).filter(Boolean);
  const states = new Map(lines.flatMap((line) => {
    const m = line.match(/^\S+\s+(.+\S)\s{2,}(\S+(?: \S+)?)$/);
    return m ? [[m[1], m[2]]] : [];
  }));
  const rows = (names ?? '').split('\n').flatMap((line) => {
    const m = line.trim().match(/^(\S+)\s+(.+)$/);
    return m ? [{ id: m[1], name: m[2], status: parseStatus(states.get(m[2]) ?? '') }] : [];
  });
  if (rows.length !== lines.length) throw new Error('libvirt could not list its VMs');
  return rows;
}

export async function listDomains(): Promise<Array<{ id: string; name: string; status: VmStatus }>> {
  for (let tries = 1; ; tries++) {
    const [table, names] = await virshBatch([['list', '--all'], ['list', '--all', '--uuid', '--name']]);
    try {
      return parseDomainLists(table, names);
    } catch (err) {
      // A VM made, renamed or deleted between the two is no reason to say that libvirt can't tell.
      if (table === null || tries === 5) throw err;
    }
  }
}

export type VmBasics = Pick<Vm, 'id' | 'name' | 'status' | 'cpus' | 'memoryMb' | 'autostart' | 'memorySaved'>;

export function parseDomInfo(info: string): VmBasics {
  const lines = info.split('\n');
  const get = (key: string): string => {
    const line = lines.find((l) => l.startsWith(key));
    return line?.split(':')[1]?.trim() ?? '';
  };
  const memKb = parseInt(get('Used memory').replace(/[^0-9]/g, '') || '0', 10);
  return {
    id: get('UUID'),
    name: get('Name'),
    status: parseStatus(get('State')),
    cpus: parseInt(get('CPU(s)') || '0', 10),
    memoryMb: Math.round(memKb / 1024),
    autostart: get('Autostart').toLowerCase() === 'enable',
    ...(get('Managed save').toLowerCase() === 'yes' ? { memorySaved: true } : {}),
  };
}

/**
 * Refuses to touch the disks of a VM that was stopped with its memory saved, as "Save" in virt-manager
 * does. Its next start doesn't boot it but lets it go on from there, on the disks it had, by the names
 * they had: with others it writes over what it doesn't know of.
 */
export function assertMemoryNotSaved({ memorySaved }: { memorySaved?: boolean }): void {
  if (!memorySaved) return;
  throw conflict('This VM was stopped with its memory saved ("Save" in virt-manager, or virsh managedsave), and goes on from there when it starts, so its disks have to stay as they are until then. Start it and shut it down first.');
}

/** Drops the memory a VM was stopped with, when the disks that go with it are about to go too. */
export async function dropSavedMemory(vmUuid: string, trace: TraceEntry[]): Promise<void> {
  if ((await needVm(vmUuid)).memorySaved) await virsh(['managedsave-remove', vmUuid], trace);
}

/**
 * What virsh prints for a VM it has no record of, on libvirt 10.0 and 11.3, and nothing else:
 * a connection that broke during the lookup prints the same line with its reason after it.
 */
export function saysNoSuchVm(stderr: string): boolean {
  const lines = stderr.split('\n').map((line) => line.trim()).filter(Boolean);
  return lines.length > 0 && lines.every((line) => /^error: (failed to get domain|Domain not found)/i.test(line));
}

export function isNoSuchVm(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status === 'number') return status === 404;
  return saysNoSuchVm(String((err as { stderr?: unknown })?.stderr ?? ''));
}

/**
 * What libvirt says of a VM, or null if it has no such VM. Anything else throws, and every guard
 * asking "is it there, is it running" has to use this: "libvirt can't say" read as "gone" waves a
 * restore or a disk move through on a running VM's disks.
 */
export async function findVm(nameOrId: string): Promise<VmBasics | null> {
  const name = validateVmName(nameOrId);
  try {
    return parseDomInfo(await virsh(['dominfo', name]));
  } catch (err) {
    if (isNoSuchVm(err)) return null;
    throw err;
  }
}

/** The same for what can't go on without one. */
export async function needVm(nameOrId: string): Promise<VmBasics> {
  const vm = await findVm(nameOrId);
  if (!vm) throw notFound('VM not found');
  return vm;
}

// ─── Definitions ─────────────────────────────────────────────────────────────

/** The definition a VM starts with next. To read, not to save: libvirt leaves the passwords out. */
export async function getVmXml(nameOrId: string): Promise<string> {
  return virsh(['dumpxml', validateVmName(nameOrId), '--inactive']);
}

/** The same with everything in it. Never traced, as the log would then have the passwords too. */
export async function getWholeXml(nameOrId: string): Promise<string> {
  return virsh(['dumpxml', validateVmName(nameOrId), '--inactive', '--security-info']);
}

/** Hands virsh a definition as the file it wants, which nobody else can read. */
export async function asFile<T>(xml: string, use: (file: string) => Promise<T>): Promise<T> {
  const file = path.join(os.tmpdir(), `virtpilot-${randomUUID()}.xml`);
  await fs.writeFile(file, xml, { encoding: 'utf8', mode: 0o600 });
  try {
    return await use(file);
  } finally {
    await fs.unlink(file).catch(() => {});
  }
}

export async function defineXml(xml: string, trace?: TraceEntry[]): Promise<void> {
  await asFile(xml, (file) => virsh(['define', file], trace));
}

/**
 * Changes a VM's saved definition. Read just before it is written, so that what has changed since
 * the caller last looked stays, and read whole: saving what plain `dumpxml` prints drops a VNC
 * password. Says whether there was anything to change.
 */
export async function changeDefinition(nameOrId: string, change: (xml: string) => string, trace?: TraceEntry[]): Promise<boolean> {
  const xml = await getWholeXml(nameOrId);
  const changed = change(xml);
  if (changed === xml) return false;
  await defineXml(changed, trace);
  return true;
}

// ─── Disks ───────────────────────────────────────────────────────────────────

/** A VM's disks and drives, as it has them now or as it will at its next start. Throws if libvirt can't say. */
export async function readVmDisks(nameOrId: string, which: 'now' | 'saved' = 'now'): Promise<DomainDisk[]> {
  return parseDomainDisks(await virsh(['dumpxml', validateVmName(nameOrId), ...(which === 'saved' ? ['--inactive'] : [])]));
}

/** What every VM here starts with next, or every other than `but`, as libvirt wrote it, where it can say. */
export async function savedDefinitions(but?: string): Promise<string[]> {
  const answers = await virshBatch((await listDomains()).filter(({ id }) => id !== but).map(({ id }) => ['dumpxml', id, '--inactive']));
  return answers.flatMap((xml) => xml ?? []);
}

/** How virsh wants a volume in one of libvirt's storage pools named, for one that a disk is given by as `pool/volume`. */
export function volumeArgs(source: string): string[] {
  const [pool, ...volume] = source.split('/');
  return [volume.join('/'), '--pool', pool];
}

/**
 * VMs' disks, those given by a pool and a volume by the path that has: another VM can have the same one by
 * that. What libvirt can't find, as in a pool that isn't started, stays as it is.
 */
export async function byPath(vms: readonly DomainDisk[][]): Promise<DomainDisk[][]> {
  const volumes = [...new Set(vms.flat().filter((disk) => disk.sourceType === 'volume').map((disk) => disk.source))];
  const plain = volumes.filter((volume) => volumeArgs(volume).every(isBatchWord));
  const answers = await virshBatch(plain.map((volume) => ['vol-path', ...volumeArgs(volume)]));
  const paths = new Map(plain.map((volume, i) => [volume, answers[i]]));
  for (const volume of volumes.filter((v) => !paths.has(v))) paths.set(volume, await virsh(['vol-path', ...volumeArgs(volume)]).catch(() => null));
  return vms.map((disks) => disks.map((disk) => (disk.sourceType === 'volume' ? volumeAt(disk, paths.get(disk.source)?.trim() ?? '') : disk)));
}

export interface Definitions {
  live: boolean;
  /** See `assertMemoryNotSaved`. */
  memorySaved?: boolean;
  now: DomainDisk[];
  saved: DomainDisk[];
  /** The targets of what is neither a disk nor a CD drive. */
  others: string[];
}

/**
 * Both of a running VM's definitions. They differ after a disk was added or taken away with the
 * guest not playing along, and a file in either is one the VM needs.
 */
export async function readDefinitions(nameOrId: string): Promise<Definitions> {
  const name = validateVmName(nameOrId);
  const [info, now, saved] = await virshBatch([['dominfo', name], ['dumpxml', name], ['dumpxml', name, '--inactive']]);
  if (info === null || now === null || saved === null) {
    // A batch can't say why, and these two read very differently to whoever gets them.
    await needVm(name);
    throw new Error(`libvirt could not say what disks ${name} has.`);
  }
  const { status, memorySaved } = parseDomInfo(info);
  return { live: isLive(status), memorySaved, now: parseDomainDisks(now), saved: parseDomainDisks(saved), others: otherTargets(now) };
}
