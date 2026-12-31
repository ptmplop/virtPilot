// Makes a new VM: its disk, its cloud-init seed, its definition. Whatever can be
// refused is, before anything is made, and if a later step fails all that was
// made goes again.

import fs from 'fs/promises';
import path from 'path';
import { randomUUID } from 'crypto';
import { config } from '../config.js';
import { badRequest, conflict, failureOf } from '../lib/httpError.js';
import { validateNicModel, validatePositiveInt, validateVmName } from '../lib/validate.js';
import { buildCloudInitIso, deleteCloudInitArtifacts, nicCloudInitFor, type NicCloudInit } from './cloudInitService.js';
import { findVm, virsh } from './domain.js';
import { hostKey } from './hostKey.js';
import * as networkService from './networkService.js';
import * as storageService from './storageService.js';
import { type TraceEntry, formatTrace } from './traceService.js';
import * as vmMetaService from './vmMetaService.js';
import { deleteVm } from './vmService.js';
import { buildDomainXml, generateMac, type CpuMode, type FirmwareMode, type NicDefinition } from './xmlBuilder.js';

export interface CreateVmRequest {
  name: string;
  cpus: number;
  memoryMb: number;
  diskGb: number;
  templateFilename?: string;
  isoFilename?: string;
  /** Which storage directory the template or ISO is in. Needed where two hold one of the same name. */
  sourceStorageDirId?: string;
  /** Where its disk goes. */
  storageDirId?: string;
  networks?: Array<{ networkId: string; staticIp?: string; isPrimary: boolean }>;
  cloudInit?: { hostname: string; username: string; password: string; sshKeys?: string[] };
  cpuMode?: CpuMode;
  nicModel?: string;
  firmware?: FirmwareMode;
  secureBoot?: boolean;
  vtpm?: boolean;
}

function oneOf<T extends string>(field: string, value: unknown, allowed: readonly T[]): T | undefined {
  if (value === undefined || value === null) return undefined;
  if (!allowed.includes(value as T)) throw badRequest(`${field} must be ${allowed.slice(0, -1).join(', ')} or ${allowed[allowed.length - 1]}.`);
  return value as T;
}

/** Something this request names that isn't there is a mistake in the request. Storage that can't be read is not. */
async function asked<T>(look: Promise<T>): Promise<T> {
  return look.catch((err: unknown) => {
    const { status, error } = failureOf(err);
    throw status === 404 ? badRequest(error) : err;
  });
}

export async function createVm(req: CreateVmRequest): Promise<{ uuid: string; name: string; output: string }> {
  const { templateFilename, isoFilename, cloudInit } = req;
  const name = validateVmName(req.name);
  const cpus = validatePositiveInt(req.cpus, 512, 'number of CPUs');
  const memoryMb = validatePositiveInt(req.memoryMb, 4_194_304, 'memory size in MB');
  const diskGb = validatePositiveInt(req.diskGb, 65_536, 'disk size in GB');
  const model = validateNicModel(req.nicModel ?? 'virtio');
  const cpuMode = oneOf('cpuMode', req.cpuMode, ['host-passthrough', 'host-model', 'maximum'] as const);
  const firmware = oneOf('firmware', req.firmware, ['uefi', 'bios'] as const);
  if (!templateFilename && !isoFilename) throw badRequest('Choose a template or an ISO: either templateFilename or isoFilename is required.');
  if (templateFilename && !cloudInit) throw badRequest('cloudInit is required for a VM made from a template.');

  const networks = req.networks ?? [];
  if (!Array.isArray(networks) || networks.length === 0) throw badRequest('At least one network is required.');
  if (networks.length > 8) throw badRequest('A VM can be given at most 8 NICs.');
  if (networks.filter((n) => n?.isPrimary).length !== 1) throw badRequest('Exactly one network must be marked as primary.');

  // libvirt wants every name to be the only one, and would say so when all the rest is done.
  if (await findVm(name)) throw conflict(`A VM named "${name}" already exists.`);
  const templatePath = templateFilename ? await asked(storageService.resolveTemplatePath(templateFilename, req.sourceStorageDirId)) : undefined;
  if (templatePath) await storageService.assertTemplateRoom(templatePath, diskGb);
  const installIsoPath = !templateFilename && isoFilename ? await asked(storageService.resolveIsoPath(isoFilename, req.sourceStorageDirId)) : undefined;

  // Everything it has is filed under this, so a VM made again under an old name never finds what the
  // old one left behind.
  const uuid = randomUUID();
  const trace: TraceEntry[] = [];
  // Until libvirt has heard of it, nothing else keeps its networks here.
  const releaseNetworks = await networkService.holdNetworks(networks.map((n) => n.networkId), name);
  let made = false;
  try {
    const wanted = [];
    for (const { networkId, staticIp, isPrimary } of networks) {
      const network = await networkService.getNetwork(networkId);
      if (!network) throw badRequest(`Network ${networkId} not found.`);
      const ip = networkService.usesStaticIps(network) ? staticIp : undefined;
      if (networkService.usesStaticIps(network) && !ip) throw badRequest(`An IP address is required on "${network.name}": staticIp is missing.`);
      wanted.push({ network, ip, isPrimary: !!isPrimary, mac: generateMac() });
    }

    made = true;
    for (const { network, ip, mac } of wanted) if (ip) await networkService.allocateSpecificIp(network.id, uuid, mac, ip);
    const nics = wanted.map(({ network, mac }): NicDefinition => ({ bridge: network.bridge, mac, model, mtu: network.mtu }));

    await storageService.ensureSystemDirs();
    // Its firmware's settings live here, whichever folder its disk is in.
    await storageService.ensureSystemVmDir(uuid);
    const machine = {
      uuid, name, cpus, memoryMb, nics, cpuMode, firmware, secureBoot: req.secureBoot, vtpm: req.vtpm,
      nvramPath: path.join(storageService.getSystemVmDir(uuid), `${uuid}-nvram.fd`),
    };

    let domainXml: string;
    if (templatePath) {
      const diskPath = await storageService.createVmDisk(uuid, templatePath, diskGb, req.storageDirId, trace);
      const ours = (await hostKey())?.publicKey;
      const sshKeys = [...(cloudInit!.sshKeys ?? [])];
      if (ours && !sshKeys.includes(ours)) sshKeys.push(ours);
      const seedNics = wanted.map(({ network, ip, isPrimary, mac }): NicCloudInit => nicCloudInitFor(network, mac, isPrimary, ip));
      const cloudInitIsoPath = await buildCloudInitIso(uuid, { ...cloudInit!, sshKeys, nics: seedNics }, trace);
      domainXml = buildDomainXml({ ...machine, diskPath, cloudInitIsoPath });
    } else {
      const diskPath = await storageService.createBlankPrimaryDisk(uuid, diskGb, req.storageDirId, trace);
      domainXml = buildDomainXml({ ...machine, diskPath, installIsoPath });
    }

    // Folders are named after UUIDs. This says whose one is to anyone who logs in to the host.
    await storageService.writeVmNameMarker(uuid, name);
    const xmlPath = path.join(config.cloudInitDir, `${uuid}-domain.xml`);
    await fs.writeFile(xmlPath, domainXml, 'utf8');
    await virsh(['define', xmlPath], trace);
    await vmMetaService.saveVmMeta({
      uuid,
      name,
      username: cloudInit?.username ?? '',
      password: cloudInit?.password ?? '',
      networks: wanted.map(({ network, ip, isPrimary, mac }) => ({ networkId: network.id, mac, ...(ip ? { ip } : {}), isPrimary })),
      createdAt: new Date().toISOString(),
      ...(templateFilename ? { sourceTemplateFilename: templateFilename } : {}),
    });
    return { uuid, name, output: formatTrace(trace) };
  } catch (err) {
    if (made) await undoPartialVm(uuid);
    throw err;
  } finally {
    releaseNetworks();
  }
}

/** Takes away all that was made for a VM that didn't come to be: gigabytes on disk, and an address nobody else could have. */
export async function undoPartialVm(uuid: string): Promise<void> {
  const steps: Array<() => Promise<unknown>> = [
    // Never defined, mostly.
    async () => { if (await findVm(uuid)) await deleteVm(uuid, true); },
    () => storageService.deleteVmDir(uuid),
    () => networkService.deallocateVmIps(uuid),
    () => vmMetaService.deleteVmMeta(uuid),
    () => deleteCloudInitArtifacts(uuid),
  ];
  for (const step of steps) await step().catch((err: unknown) => console.warn(`[vm] Left behind by a VM that was not made (${uuid}): ${failureOf(err).error}`));
}
