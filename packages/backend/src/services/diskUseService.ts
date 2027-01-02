// Who reads a file. Asked before a template or an ISO is deleted, moved or
// replaced: a VM's disk holds only what has changed since its template, and a VM
// with a missing disc in its drive doesn't start.
//
// The answer comes from the disks and definitions themselves. The template a VM
// was made from is on record too, but a clone or a restored VM has a copy of that
// record and no need of the template.

import fs from 'fs/promises';
import path from 'path';
import { parseDomainDisks, type DomainDisk } from '../lib/domainDisks.js';
import { conflict, UnlessAnyway } from '../lib/httpError.js';
import { isForAPage } from '../lib/page.js';
import { listed, whyNotFree, type TakenAway, type TemplateUser } from '../lib/templateUse.js';
import { backingOf, chainOf } from './diskChain.js';
import { virshBatch } from './safeExec.js';
import * as storageDirService from './storageDirService.js';
import { identityOf } from './storageDirService.js';
import * as storageService from './storageService.js';
import { listVmMetas } from './vmMetaService.js';
import { byPath, findVm, listDomains } from './domain.js';

/** What a VM's disks and the discs in its drives are on, with a name for what has no path. `images` are the disks that have one. */
export interface VmFiles { id: string; name: string; disks: string[]; discs: string[]; images: DomainDisk[] }

/** The files every VM has, in what it runs with now and in what it starts with next. Throws if libvirt can't say. */
export async function listVmFiles(): Promise<VmFiles[]> {
  const domains = await listDomains();
  const answers = await virshBatch(domains.flatMap(({ id }) => [['dumpxml', id], ['dumpxml', id, '--inactive']]));
  const vms: Array<{ id: string; name: string; all: DomainDisk[] }> = [];
  for (const [i, { id, name }] of domains.entries()) {
    const definitions = answers.slice(i * 2, i * 2 + 2);
    if (definitions.some((xml) => xml === null)) {
      // Deleted since it was listed, or libvirt not answering, which are not the same.
      if (await findVm(id)) throw new Error(`libvirt could not say what disks ${name} has.`);
      continue;
    }
    vms.push({ id, name, all: definitions.flatMap((xml) => parseDomainDisks(xml!)) });
  }
  const resolved = await byPath(vms.map(({ all }) => all));
  return vms.map(({ id, name }, i) => {
    const on = (device: 'disk' | 'cdrom') => resolved[i].filter((d) => d.device === device && d.source);
    const files = (disks: DomainDisk[]) => [...new Set(disks.flatMap((d) => [d.source, ...d.under]))];
    const images = on('disk').filter((d) => d.source.startsWith('/'));
    return { id, name, disks: files(on('disk')), discs: files(on('cdrom')), images: [...new Map(images.map((d) => [d.source, d])).values()] };
  });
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
 * Every file that VMs read a disk or a disc through, by its identity, with their names. One whose disk can't be
 * read all the way down has at least the part that its definition names. For a page that is good enough
 * for a disk that is closed to VirtPilot too, as those are read by root, one after the other.
 */
export async function vmsByFile(vms: readonly VmFiles[]): Promise<Map<string, string[]>> {
  const using = new Map<string, string[]>();
  for (const vm of vms) {
    const chains = await Promise.all(vm.images.map((image) => chainOf(image, { evenIfClosed: !isForAPage() }).catch(() => [])));
    for (const file of await identitiesOf([...new Set([...vm.disks, ...vm.discs, ...chains.flat()])])) using.set(file, [...(using.get(file) ?? []), vm.name]);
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

/** The VMs with a disk or a snapshot layered on a template, kept disks of deleted ones and those of VMs this host doesn't know included. */
export async function vmsBuiltOn(template: string): Promise<TemplateUser[]> {
  const wanted = await identityOf(template);
  const vms = await listVmFiles();
  const metas = new Map((await listVmMetas()).map((meta) => [meta.uuid, meta]));
  const locations = await storageDirService.listAllDiskLocations();
  const on = new Map<string, TemplateUser>();

  const userOf = async (vmUuid: string, folder: string): Promise<TemplateUser> => {
    const defined = vms.find((vm) => vm.id === vmUuid);
    if (defined) return { name: defined.name, as: 'vm' };
    const marked = await fs.readFile(path.join(storageService.getSystemVmDir(vmUuid), 'name.txt'), 'utf8').catch(() => '');
    const known = marked.trim() || metas.get(vmUuid)?.name || (locations.some((l) => l.vmUuid === vmUuid) ? vmUuid : '');
    return known ? { name: known, as: 'kept' } : { name: folder, as: 'unknown' };
  };
  // Where a disk can't be read, what is on record about its VM is all there is to go by.
  const isOnRecord = (vmUuid: string) => metas.get(vmUuid)?.sourceTemplateFilename === path.basename(template);
  const readsIt = async (vmUuid: string, folder: string, look: () => Promise<Array<string | null>>): Promise<void> => {
    if (on.has(vmUuid)) return;
    const under = await look().catch(() => null);
    const found = under ? (await identitiesOf(under.filter((file) => file !== null))).has(wanted) : isOnRecord(vmUuid);
    if (found) on.set(vmUuid, await userOf(vmUuid, folder));
  };

  // Every image in VirtPilot's folders, as snapshots leave some that no definition names.
  const looked = new Set<string>();
  for (const dir of await storageDirService.getDirsForPurpose('vmDisks')) {
    const root = storageDirService.getVmDisksSubdir(dir);
    if (await storageDirService.whyUnreadable(dir, 'vmDisks')) {
      for (const loc of locations.filter((l) => l.storageDirId === dir.id)) await readsIt(loc.vmUuid, path.join(root, loc.vmUuid), () => Promise.reject(new Error('unreadable')));
      continue;
    }
    for (const vmUuid of (await fs.readdir(root).catch(() => [] as string[])).filter((name) => /^[0-9a-f-]{36}$/.test(name))) {
      const folder = path.join(root, vmUuid);
      for (const file of (await fs.readdir(folder).catch(() => [] as string[])).filter((name) => name.endsWith('.qcow2'))) {
        const image = path.join(folder, file);
        looked.add(image);
        await readsIt(vmUuid, folder, async () => [await backingOf(image)]);
      }
    }
  }
  // And those a VM has anywhere else, all the way down.
  for (const vm of vms) {
    for (const disk of vm.images.filter((image) => !looked.has(image.source))) {
      await readsIt(vm.id, path.dirname(disk.source), async () => (await chainOf(disk, { evenIfClosed: true })).slice(1));
    }
    if (vm.disks.includes(template) || (await identitiesOf(vm.disks)).has(wanted)) on.set(vm.id, { name: vm.name, as: 'vm' });
  }
  return [...on.values()];
}

/**
 * Refuses, naming them, to take a template away from the VMs built on it. With `anyway` only this
 * host's own stand in the way, and disks kept from them.
 */
export async function assertTemplateFree(template: string, toBe: TakenAway, { anyway = false } = {}): Promise<void> {
  const why = whyNotFree(path.basename(template), toBe, await vmsBuiltOn(template));
  if (!why || (why.ask && anyway)) return;
  throw why.ask ? new UnlessAnyway(why.words) : conflict(why.words);
}

/** Refuses, naming them, to take an ISO out from under the VMs that have it in a drive. */
export async function assertIsoFree(iso: string, toBe: TakenAway): Promise<void> {
  const names = await vmsWithDisc(iso);
  if (names.length === 0) return;
  throw conflict(`"${path.basename(iso)}" can't be ${toBe}: it is in a drive of ${names.length === 1 ? '1 VM' : `${names.length} VMs`} (${listed(names)}). Eject it there first.`);
}
