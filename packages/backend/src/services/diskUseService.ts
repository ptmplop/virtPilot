// Who reads a file. Asked before a template or an ISO is deleted, moved or
// replaced: a VM's disk holds only what has changed since its template, and a VM
// with a missing disc in its drive doesn't start.
//
// The answer comes from the disks and definitions themselves. The template a VM
// was made from is on record too, but a clone or a restored VM has a copy of that
// record and no need of the template.

import fs from 'fs/promises';
import path from 'path';
import { isImage, parseDomainDisks, type DomainDisk } from '../lib/domainDisks.js';
import { conflict } from '../lib/httpError.js';
import { backingOf, chainOf } from './diskChain.js';
import { virshBatch } from './safeExec.js';
import * as storageDirService from './storageDirService.js';
import { identityOf } from './storageDirService.js';
import * as storageService from './storageService.js';
import { listVmMetas } from './vmMetaService.js';
import { findVm, listDomains } from './domain.js';

export interface VmFiles { id: string; name: string; disks: string[]; discs: string[]; images: DomainDisk[] }

/** The files every VM has, in what it runs with now and in what it starts with next. Throws if libvirt can't say. */
export async function listVmFiles(): Promise<VmFiles[]> {
  const domains = await listDomains();
  const answers = await virshBatch(domains.flatMap(({ id }) => [['dumpxml', id], ['dumpxml', id, '--inactive']]));
  const vms: VmFiles[] = [];
  for (const [i, { id, name }] of domains.entries()) {
    const definitions = answers.slice(i * 2, i * 2 + 2);
    if (definitions.some((xml) => xml === null)) {
      // Deleted since it was listed, or libvirt not answering, which are not the same.
      if (await findVm(id)) throw new Error(`libvirt could not say what disks ${name} has.`);
      continue;
    }
    const all = definitions.flatMap((xml) => parseDomainDisks(xml!));
    const files = (device: 'disk' | 'cdrom') => [...new Set(all.filter((d) => d.device === device).flatMap((d) => [d.source, ...d.under]).filter((f) => f.startsWith('/')))];
    vms.push({ id, name, disks: files('disk'), discs: files('cdrom'), images: [...new Map(all.filter(isImage).map((d) => [d.source, d])).values()] });
  }
  return vms;
}

// By what they are, not by their paths: a folder can have two, and each disk keeps the one it was made under.
const identitiesOf = async (files: readonly string[]): Promise<Set<string>> => new Set(await Promise.all(files.map(identityOf)));

/** The VMs with an ISO in a drive, by name. */
export async function vmsWithDisc(iso: string): Promise<string[]> {
  const wanted = await identityOf(iso);
  const names: string[] = [];
  for (const vm of await listVmFiles()) {
    if (vm.discs.includes(iso) || (await identitiesOf(vm.discs)).has(wanted)) names.push(vm.name);
  }
  return names;
}

/**
 * Every file that VMs read a disk through, by its identity, with their names. One whose disk can't be
 * read all the way down has at least the part that its definition names.
 */
export async function vmsByFile(vms: readonly VmFiles[]): Promise<Map<string, string[]>> {
  const using = new Map<string, string[]>();
  for (const vm of vms) {
    const chains = await Promise.all(vm.images.map((image) => chainOf(image).catch(() => [])));
    for (const file of await identitiesOf([...new Set([...vm.disks, ...chains.flat()])])) using.set(file, [...(using.get(file) ?? []), vm.name]);
  }
  return using;
}

/**
 * Refuses to take files away that a VM other than their own has its disks on: one made by hand from
 * a disk that was kept when its VM was deleted. libvirt not saying throws, as it might be one.
 */
export async function assertNoOtherVm(ownerUuid: string, files: readonly string[], toBe: 'attached' | 'deleted' | 'downloaded' | 'moved'): Promise<void> {
  if (files.length === 0) return;
  const using = await vmsByFile((await listVmFiles()).filter((vm) => vm.id !== ownerUuid));
  for (const file of files) {
    const names = using.get(await identityOf(file));
    if (names) throw conflict(`${path.basename(file)} can't be ${toBe}: ${listed(names)} ${names.length === 1 ? 'has' : 'have'} a disk on it. Take it away from ${names.length === 1 ? 'that VM' : 'those VMs'} first.`);
  }
}

/** The VMs with a disk or a snapshot layered on a template, by name, kept disks of deleted ones and another host's on the same share included. */
export async function vmsBuiltOn(template: string): Promise<string[]> {
  const wanted = await identityOf(template);
  const vms = await listVmFiles();
  const metas = new Map((await listVmMetas()).map((meta) => [meta.uuid, meta]));
  const on = new Map<string, string>();

  const nameOf = async (vmUuid: string): Promise<string> => {
    const defined = vms.find((vm) => vm.id === vmUuid);
    if (defined) return defined.name;
    const marked = await fs.readFile(path.join(storageService.getSystemVmDir(vmUuid), 'name.txt'), 'utf8').catch(() => '');
    const known = marked.trim() || metas.get(vmUuid)?.name;
    return known ? `${known}, deleted with its disks kept` : `${vmUuid}, not a VM of this host`;
  };
  // Where a disk can't be read, what is on record about its VM is all there is to go by.
  const isOnRecord = (vmUuid: string) => metas.get(vmUuid)?.sourceTemplateFilename === path.basename(template);
  const readsIt = async (vmUuid: string, look: () => Promise<Array<string | null>>): Promise<void> => {
    if (on.has(vmUuid)) return;
    const under = await look().catch(() => null);
    const found = under ? (await identitiesOf(under.filter((file) => file !== null))).has(wanted) : isOnRecord(vmUuid);
    if (found) on.set(vmUuid, await nameOf(vmUuid));
  };

  // Every image in VirtPilot's folders, as snapshots leave some that no definition names.
  const looked = new Set<string>();
  const locations = await storageDirService.listAllDiskLocations();
  for (const dir of await storageDirService.getDirsForPurpose('vmDisks')) {
    if (await storageDirService.whyUnreadable(dir, 'vmDisks')) {
      for (const loc of locations.filter((l) => l.storageDirId === dir.id)) await readsIt(loc.vmUuid, () => Promise.reject(new Error('unreadable')));
      continue;
    }
    const root = storageDirService.getVmDisksSubdir(dir);
    for (const vmUuid of (await fs.readdir(root).catch(() => [] as string[])).filter((name) => /^[0-9a-f-]{36}$/.test(name))) {
      for (const file of (await fs.readdir(path.join(root, vmUuid)).catch(() => [] as string[])).filter((name) => name.endsWith('.qcow2'))) {
        const image = path.join(root, vmUuid, file);
        looked.add(image);
        await readsIt(vmUuid, async () => [await backingOf(image)]);
      }
    }
  }
  // And those a VM has anywhere else, all the way down.
  for (const vm of vms) {
    for (const disk of vm.images.filter((image) => !looked.has(image.source))) {
      await readsIt(vm.id, async () => (await chainOf(disk)).slice(1));
    }
    if (vm.disks.includes(template) || (await identitiesOf(vm.disks)).has(wanted)) on.set(vm.id, vm.name);
  }
  return [...on.values()];
}

const listed = (names: readonly string[]): string => (names.length > 6 ? `${names.slice(0, 5).join(', ')} and ${names.length - 5} more` : names.join(', '));

/** Refuses, naming them, to take a template away from the VMs built on it. */
export async function assertTemplateFree(template: string, toBe: 'deleted' | 'moved' | 'replaced'): Promise<void> {
  const names = await vmsBuiltOn(template);
  if (names.length === 0) return;
  const [vms, their, them] = names.length === 1 ? ['1 VM is', 'Its disk holds', 'that VM'] : [`${names.length} VMs are`, 'Their disks hold', 'those VMs'];
  throw conflict(`"${path.basename(template)}" can't be ${toBe}: ${vms} built on it (${listed(names)}). ${their} only what has changed since, and can't be read without it. Delete ${them} first.`);
}

/** Refuses, naming them, to take an ISO out from under the VMs that have it in a drive. */
export async function assertIsoFree(iso: string, toBe: 'deleted' | 'moved' | 'replaced'): Promise<void> {
  const names = await vmsWithDisc(iso);
  if (names.length === 0) return;
  throw conflict(`"${path.basename(iso)}" can't be ${toBe}: it is in a drive of ${names.length === 1 ? '1 VM' : `${names.length} VMs`} (${listed(names)}). Eject it there first.`);
}
