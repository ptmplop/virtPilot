// VMs as a whole: listing them, their NICs, and their power, from the start that
// everything goes through to deleting one. Their definitions are read and changed
// in domain.ts, their disks are in vmDisks.ts and their snapshots in snapshotService.ts.

import fs from 'fs/promises';
import { listVmMetas } from './vmMetaService.js';
import { ensureBridges, ipInCidr, listNetworks, type Network } from './networkService.js';
import { getRecentVmCpu, guestMemory } from './vmMetricsService.js';
import type { Vm, VmNic, VmStatus, VmSummary, VmStatsSample, VmStatsResponse } from '../types.js';
import { type TraceEntry, formatTrace } from './traceService.js';
import { run, virshBatch } from './safeExec.js';
import * as deviceService from './deviceService.js';
import { isSeed } from './cloudInitService.js';
import { agentAnswers, agentMayListen } from './guestAgent.js';
import { ALL_DAY, asFile, assertMemoryNotSaved, changeDefinition, dropSavedMemory, findVm, getWholeXml, isLive, listDomains, needVm, parseDomInfo, parseStatus, readVmDisks, virsh, type VmBasics } from './domain.js';
import { assertNothingBuiltOn, forgetCachedChain, mergeEverything } from './imageLayers.js';
import { nvramIsShared } from './nvram.js';
import { assertDisksReady, getVmDisks, whyPaused } from './vmDisks.js';
import { heldBecause, holdVm, HOLD_FROM_CHANGE } from './vmHold.js';
import { orderForOnce, withBootOrder, withNoneEmptyOnUsb } from '../lib/domainEdits.js';
import { stripBackingStores } from '../lib/hostdevXml.js';
import { badRequest, conflict, failureOf, HttpError } from '../lib/httpError.js';
import { layerTarget } from '../lib/snapshotChain.js';
import { explainStorageFailure } from '../lib/storageErrors.js';
import { parseDhcpLeases, parseDomIfAddr, pickVmIp, type NicAddress } from '../lib/vmAddresses.js';
import { isBatchWord } from '../lib/virshBatch.js';
import { buildInterfaceXml } from './xmlBuilder.js';
import {
  validateVmName,
  validateBridgeName,
  validateMac,
  validateNicModel,
  validateNonNegativeInt,
  validatePositiveInt,
} from '../lib/validate.js';

// Most callers pass a UUID, some a name. validateVmName's pattern permits both.

// ─── Listing ──────────────────────────────────────────────────────────────────

/**
 * Every VM with the NICs it is defined with, running or not, as cheaply as that can be read.
 * Takes the networks its caller already holds: read again here, a failure would leave a NIC
 * under its libvirt name, and a guard comparing bridges would pass it.
 */
export async function listVmsWithNics(networks: readonly NetworkRef[]): Promise<Array<{ id: string; name: string; status: VmStatus; nics: VmNic[] }>> {
  return readNicsOf(await listDomains(), networks);
}

export async function listVmsRaw(): Promise<VmSummary[]> {
  const domains = await listDomains();
  // `dominfo` holds all a row here needs, and a running VM's definition whether it is worth asking its
  // agent. The rest of getVmInfo costs several processes a VM, and this is on a five second timer.
  const on = domains.filter((vm) => vm.status === 'running');
  const [infos, definitions] = await Promise.all([
    virshBatch(domains.map((vm) => ['dominfo', vm.id])),
    virshBatch(on.map((vm) => ['dumpxml', vm.id])),
  ]);
  // Nothing at all is libvirt not answering: an error keeps the list the browser has, where
  // rows with nothing in them would say every VM has no CPUs.
  if (domains.length > 0 && infos.every((info) => info === null)) throw new Error('libvirt did not answer');
  const vms: VmSummary[] = domains.map(({ id, name, status }, i) => {
    const info = infos[i];
    if (!info) return { id, name, status, cpus: 0, memoryMb: 0 };
    const { cpus, memoryMb, autostart } = parseDomInfo(info);
    return { id, name, status, cpus, memoryMb, autostart };
  });

  // One process each, side by side: an agent that hangs is given three seconds, and none waits for another.
  const answers = new Map(await Promise.all(on.map(async ({ id }, i) =>
    [id, agentMayListen(definitions[i] ?? '') && await agentAnswers(id)] as const)));
  for (const vm of vms) if (vm.status === 'running') vm.guestAgent = answers.get(vm.id) ?? false;

  // Enrich with the source image (for client-side OS-logo derivation) and
  // recent CPU history (for roster sparklines). Best-effort: one metadata file
  // read + one metrics query for the whole list, so it stays cheap.
  try {
    const metas = await listVmMetas();
    const metaByUuid = new Map(metas.map((m) => [m.uuid, m]));
    const cpuByUuid = getRecentVmCpu();
    for (const vm of vms) {
      const filename = metaByUuid.get(vm.id)?.sourceTemplateFilename;
      if (filename) vm.sourceTemplateFilename = filename;
      const spark = cpuByUuid.get(vm.id);
      if (spark && spark.length) vm.cpuSpark = spark;
    }
  } catch { /* enrichment is best-effort — roster degrades gracefully */ }

  return vms;
}

/**
 * No NICs: nothing here needs them but the VM's page, which asks with getVmNics, whose failure
 * means something different. Throws if the VM isn't there or libvirt can't say.
 */
export async function getVmInfo(nameOrId: string): Promise<Omit<Vm, 'nics'>> {
  const name = validateVmName(nameOrId);
  const basics = await needVm(name);
  const [disks, vnc, guestAgent, pausedBecause] = await Promise.all([
    getVmDisks(name),
    // A stopped VM has none, and neither has one made without.
    isLive(basics.status) ? virsh(['vncdisplay', name]).catch(() => '') : '',
    basics.status === 'running' ? agentAnswers(name) : undefined,
    basics.status === 'paused' ? whyPaused(name).catch(() => undefined) : undefined,
  ]);
  const vncDisplay = vnc.trim() || undefined;
  const display = vncDisplay?.match(/:(\d+)/)?.[1];
  return { ...basics, disks, vncDisplay, vncPort: display ? 5900 + Number(display) : undefined, guestAgent, pausedBecause };
}

function parseDomIfList(out: string): VmNic[] {
  const nics: VmNic[] = [];
  for (const line of out.split('\n').slice(2).filter(Boolean)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 5) continue;
    const target = parts[0];
    const type = parts[1];
    const source = parts[2];
    const model = parts[3];
    const mac = parts[4];
    nics.push({ mac, source, type, model, target });
  }
  return nics;
}

/**
 * A running VM has two definitions, and they can differ. `virsh attach-interface --config` saves
 * a NIC for its next start, which plain `domiflist` doesn't show, and with no flags it plugs one
 * in until then. virt-manager or `virsh edit` can leave a MAC on one network now and another
 * next time, which is two rows here. A NIC in either is on that network: take the network away
 * and the VM loses it now or can't start later. Sources must already be bridges, or the same NIC
 * could differ only in how it is written.
 */
export function mergeNicDefinitions(live: VmNic[], saved: VmNic[]): VmNic[] {
  const same = (a: VmNic, b: VmNic) => a.mac.toLowerCase() === b.mac.toLowerCase() && a.source === b.source;
  return [
    ...live.map((n): VmNic => {
      const copy = saved.find((s) => same(n, s));
      if (!copy) return { ...n, onlyIn: 'live' };
      return copy.type === n.type ? n : { ...n, savedType: copy.type };
    }),
    ...saved.filter((s) => !live.some((n) => same(n, s))).map((n): VmNic => ({ ...n, onlyIn: 'saved' })),
  ];
}

type NetworkRef = Pick<Network, 'bridge' | 'libvirtName'>;

// A failed read is said, never read as no NICs: that would pass the guard on deleting a network
// with a VM on it. A table with no NICs still has its heading and rule.
function nicTable(answer: string | null): VmNic[] | null {
  return answer && /^-+$/.test(answer.split('\n')[1]?.trim() ?? '') ? parseDomIfList(answer) : null;
}

/** These VMs only, for a pass that has no business reading every VM on the host. A VM not returned isn't on it. */
export async function listNicsOf(ids: readonly string[], networks: readonly NetworkRef[]): Promise<Array<{ id: string; name: string; status: VmStatus; nics: VmNic[] }>> {
  return readNicsOf((await listDomains()).filter((vm) => ids.includes(vm.id)), networks);
}

/** All in one process, and a stopped VM is asked once, as it has the one definition. */
async function readNicsOf<T extends { id: string; status: VmStatus }>(vms: readonly T[], networks: readonly NetworkRef[]): Promise<Array<T & { nics: VmNic[] }>> {
  const asked = vms.map(({ id, status }) => [['domiflist', id], ...(status === 'stopped' ? [] : [['domiflist', id, '--inactive']])]);
  const answers = await virshBatch(asked.flat());
  const there: T[] = [];
  const definitions: Array<{ live: VmNic[]; saved: VmNic[] | null }> = [];
  for (const [i, vm] of vms.entries()) {
    const [live, saved] = answers.splice(0, asked[i].length).map(nicTable);
    if (!live || saved === null) {
      // Deleted since it was listed, or libvirt not answering, which are not the same.
      if (await findVm(vm.id)) throw new Error(`libvirt could not list the NICs of ${vm.id}`);
      continue;
    }
    there.push(vm);
    definitions.push({ live, saved: saved ?? null });
  }
  const nics = await resolveNics(definitions, networks);
  return there.map((vm, i) => ({ ...vm, nics: nics[i] }));
}

async function resolveNics(definitions: ReadonlyArray<{ live: VmNic[]; saved: VmNic[] | null }>, networks: readonly NetworkRef[]): Promise<VmNic[][]> {
  const refs = [...networks, ...await osBridgeOwners(definitions.flatMap(({ live, saved }) => [...live, ...(saved ?? [])]), networks)];
  return definitions.map(({ live, saved }) => {
    const now = withBridgeSources(live, refs);
    return saved ? mergeNicDefinitions(now, withBridgeSources(saved, refs)) : now;
  });
}

/**
 * A NIC made outside VirtPilot, with virsh or virt-manager, names the libvirt network where
 * VirtPilot's own name its bridge. Everything after this, the browser too, knows a network by
 * its bridge, so the difference is dealt with where NICs are read. `type` still says how the
 * NIC is attached, and a libvirt network VirtPilot doesn't know keeps its name. `bridge` as well
 * as `network`, as that is what a running VM says of a NIC on a libvirt network in bridge mode.
 */
export function withBridgeSources(nics: VmNic[], networks: readonly NetworkRef[]): VmNic[] {
  return nics.map((nic) => {
    const network = nic.type === 'network' || nic.type === 'bridge' ? networks.find((n) => n.libvirtName === nic.source) : undefined;
    return network ? { ...nic, source: network.bridge } : nic;
  });
}

/** Whether a NIC's source is on this host, as a device or a libvirt network, known to VirtPilot or not. */
export async function nicSourceExists(source: string): Promise<boolean> {
  if ((await listNetworks()).some((n) => n.bridge === source || n.libvirtName === source)) return true;
  if (!isBatchWord(source)) return true;
  if (await fs.access(`/sys/class/net/${source}`).then(() => true, () => false)) return true;
  // Only for what libvirt says it has no record of: if it can't say, this is no time to warn.
  return virsh(['net-info', source]).then(() => true, (err: { stderr?: unknown }) => !/Network not found/i.test(String(err?.stderr ?? '')));
}

/** Running VMs' NICs on a network, by MAC, and what those guests' agents say those NICs hold. */
export async function guestsOn(network: NetworkRef): Promise<{ owner: Map<string, string>; names: Map<string, string>; addresses: NicAddress[] }> {
  const owner = new Map<string, string>();
  const names = new Map<string, string>();
  const vms = (await listVmsWithNics([network])).filter((vm) => vm.status === 'running' && vm.nics.some((nic) => nic.source === network.bridge));
  for (const vm of vms) {
    names.set(vm.id, vm.name);
    for (const nic of vm.nics) {
      if (nic.source === network.bridge && nic.onlyIn !== 'saved') owner.set(nic.mac.toLowerCase(), vm.id);
    }
  }
  const answers = await virshBatch(vms.map((vm) => ['domifaddr', vm.id, '--source', 'agent']));
  return { owner, names, addresses: answers.flatMap((answer) => parseDomIfAddr(answer ?? '')).filter((a) => owner.has(a.mac)) };
}

/** The bridge `virsh net-info` names, which a network in macvtap mode doesn't have. */
export function parseNetInfoBridge(info: string): string | null {
  return info.match(/^Bridge:\s*(\S+)/m)?.[1] ?? null;
}

/**
 * An OS bridge VirtPilot has a record of can belong to a libvirt network it doesn't: virbr0 to
 * `default`, or br0 to a network in bridge mode on it. A NIC on that network by name is on that
 * bridge. Asked only with such a record to match, which most hosts don't have, and at worst a
 * NIC reads under its libvirt name: every network VirtPilot would refuse to delete is in the list.
 */
async function osBridgeOwners(nics: readonly VmNic[], networks: readonly NetworkRef[]): Promise<NetworkRef[]> {
  const osBridges = new Set(networks.filter((n) => !n.libvirtName).map((n) => n.bridge));
  if (osBridges.size === 0) return [];
  const known = new Set(networks.flatMap((n) => [n.libvirtName, n.bridge]));
  const named = [...new Set(nics.filter((n) => (n.type === 'network' || n.type === 'bridge') && !known.has(n.source)).map((n) => n.source))].filter(isBatchWord);
  // A real device is what a `bridge` NIC's source usually is. A network called the same would mislabel it.
  const present = await Promise.all(named.map((name) => fs.access(`/sys/class/net/${name}`).then(() => true, () => false)));
  const names = named.filter((_, i) => !present[i]);
  if (names.length === 0) return [];
  const infos = await virshBatch(names.map((name) => ['net-info', name])).catch(() => [] as Array<string | null>);
  return names.flatMap((libvirtName, i) => {
    const bridge = parseNetInfoBridge(infos[i] ?? '');
    return bridge && osBridges.has(bridge) ? [{ libvirtName, bridge }] : [];
  });
}

export async function getVmNics(nameOrId: string): Promise<VmNic[]> {
  const name = validateVmName(nameOrId);
  const [liveAnswer, savedAnswer, savedXml] = await virshBatch([['domiflist', name], ['domiflist', name, '--inactive'], ['dumpxml', name, '--inactive']]);
  const live = nicTable(liveAnswer);
  const saved = nicTable(savedAnswer);
  if (!live || !saved) {
    // A batch can't say why. Worth asking, as these two read very differently to whoever gets them.
    await needVm(name);
    throw new Error(`libvirt could not list the NICs of ${name}`);
  }
  const [nics] = await resolveNics([{ live, saved }], await listNetworks());

  try {
    const savedLimits = parseNicBandwidthFromXml(savedXml ?? '');
    // A NIC only on the running VM isn't in the saved XML. Worth asking only for one of those.
    const liveLimits = nics.some((n) => n.onlyIn === 'live') ? parseNicBandwidthFromXml(await virsh(['dumpxml', name])) : savedLimits;
    for (const nic of nics) {
      const bw = (nic.onlyIn === 'live' ? liveLimits : savedLimits).get(nic.mac.toLowerCase());
      if (bw) {
        if (bw.inboundKbps !== undefined) nic.inboundKbps = bw.inboundKbps;
        if (bw.outboundKbps !== undefined) nic.outboundKbps = bw.outboundKbps;
      }
    }
  } catch {
    // bandwidth info is best-effort; ignore if dumpxml fails
  }

  return nics;
}

/** The NICs a domain's XML defines, in its order. Where a VM is built from that XML, this is what it must re-key, whatever libvirt says later. */
export function parseInterfacesFromXml(xml: string): Array<{ mac: string; model: string; source: string }> {
  return [...xml.matchAll(/<interface\b[^>]*>([\s\S]*?)<\/interface>/g)].flatMap(([, block]) => {
    const mac = block.match(/<mac\s+address=['"]([^'"]+)['"]/)?.[1];
    if (!mac) return [];
    const model = block.match(/<model\s+type=['"]([^'"]+)['"]/)?.[1] ?? '-';
    // A running VM's definition names both the network and its bridge, and the network is what counts.
    const source = block.match(/<source\s[^>]*\bnetwork=['"]([^'"]+)['"]/)?.[1] ?? block.match(/<source\s[^>]*\b(?:bridge|dev)=['"]([^'"]+)['"]/)?.[1] ?? '-';
    return [{ mac, model, source }];
  });
}

function parseNicBandwidthFromXml(xml: string): Map<string, { inboundKbps?: number; outboundKbps?: number }> {
  const result = new Map<string, { inboundKbps?: number; outboundKbps?: number }>();
  const ifaceRegex = /<interface\b[^>]*>([\s\S]*?)<\/interface>/g;
  let match;
  while ((match = ifaceRegex.exec(xml)) !== null) {
    const block = match[1];
    const macMatch = block.match(/<mac\s+address=['"]([^'"]+)['"]/);
    if (!macMatch) continue;
    const mac = macMatch[1].toLowerCase();
    const bwMatch = block.match(/<bandwidth\b[^>]*>([\s\S]*?)<\/bandwidth>/);
    if (!bwMatch) continue;
    const bw = bwMatch[1];
    const inbAvg = bw.match(/<inbound\b[^>]*\baverage=['"](\d+)['"]/);
    const outbAvg = bw.match(/<outbound\b[^>]*\baverage=['"](\d+)['"]/);
    result.set(mac, {
      inboundKbps: inbAvg ? parseInt(inbAvg[1], 10) : undefined,
      outboundKbps: outbAvg ? parseInt(outbAvg[1], 10) : undefined,
    });
  }
  return result;
}

/**
 * The address of each NIC, from whatever knows it. Sources fill in for each other
 * NIC by NIC: the host's ARP cache knows nothing about a VXLAN it never talks on,
 * while the network's own lease table does, and a bridge NIC never shows under
 * `--source lease`.
 */
export async function getVmInterfaceIps(nameOrId: string): Promise<Record<string, string>> {
  const name = validateVmName(nameOrId);
  const result: Record<string, string> = {};
  // The agent last, as the one that can stall, and a batch keeps what it had finished.
  const [arp, state, agent] = await virshBatch([
    ['domifaddr', name, '--source', 'arp'],
    ['domstate', name],
    ['domifaddr', name, '--source', 'agent'],
  ]).catch(() => [] as Array<string | null>);
  for (const answer of [agent, arp]) {
    for (const { mac, ip } of parseDomIfAddr(answer ?? '')) result[mac] ??= ip;
  }
  try {
    // A lease outlives a stopped VM by its whole lease time: an address it doesn't have.
    const running = parseStatus(state ?? '') !== 'stopped';
    // A NIC saved for its next start isn't connected, though an old lease may still name it.
    const missing = running ? (await getVmNics(name)).filter((nic) => nic.onlyIn !== 'saved' && !result[nic.mac.toLowerCase()]) : [];
    if (missing.length > 0) {
      for (const net of await listNetworks()) {
        if (!net.libvirtName || !missing.some((nic) => nic.source === net.bridge)) continue;
        const leases = parseDhcpLeases(await virsh(['net-dhcp-leases', net.libvirtName]).catch(() => ''));
        for (const nic of missing) {
          const ip = nic.source === net.bridge ? leases.get(nic.mac.toLowerCase()) : undefined;
          if (ip) result[nic.mac.toLowerCase()] = ip;
        }
      }
    }
  } catch { /* best-effort: the NIC shows as not resolved yet */ }
  return result;
}

/**
 * Best-effort resolution of a VM's primary IPv4 address.
 *
 * Deliberately consults libvirt's DHCP leases, not just ARP. A VM on a managed
 * NAT network has no static address recorded, so ARP was the only source — and
 * ARP entries expire. Applying a deny-all inbound firewall therefore starved
 * the very lookup the *next* firewall apply depends on, leaving the operator
 * unable to change the rules back. A lease is bookkeeping libvirt owns; it
 * survives the guest being unreachable.
 */
export async function resolveVmIp(nameOrId: string): Promise<string | null> {
  const id = validateVmName(nameOrId);

  // 1. A statically-allocated address is authoritative and free to read.
  let primaryMac: string | undefined;
  try {
    const metas = await listVmMetas();
    const meta = metas.find((m) => m.uuid === id.toLowerCase());
    const primary = meta?.networks?.find((n) => n.isPrimary);
    if (primary?.ip) return primary.ip;
    primaryMac = primary?.mac.toLowerCase();
  } catch { /* fall through */ }

  // A lease outlives a stopped VM by its whole lease time: an address it doesn't have.
  if (parseStatus(await virsh(['domstate', id]).catch(() => '')) === 'stopped') return null;

  // The primary NIC's address wins wherever it turns up. Until a source has it, any
  // other address is only held in reserve, for showing and for the SSH console. The
  // firewall needs a stricter answer: see firewallSync.
  let reserve: string | null = null;
  const found = (addresses: NicAddress[]): string | null => {
    reserve ??= pickVmIp(addresses);
    return primaryMac ? addresses.find((a) => a.mac === primaryMac)?.ip ?? null : reserve;
  };

  // 2. Ask the guest, then the host's ARP cache.
  for (const source of ['agent', 'lease', 'arp'] as const) {
    try {
      const ip = found(parseDomIfAddr(await virsh(['domifaddr', id, '--source', source])));
      if (ip) return ip;
    } catch { /* try the next source */ }
  }

  // 3. The lease table of whichever managed network the VM's NICs sit on.
  //    `domifaddr --source lease` does not always find it; the per-network
  //    listing does.
  try {
    const nics = (await getVmNics(id)).filter((n) => n.onlyIn !== 'saved');
    const macs = nics.map((n) => n.mac.toLowerCase());
    const networks = await listNetworks();
    for (const net of networks) {
      if (!net.libvirtName || !nics.some((n) => n.source === net.bridge)) continue;
      const leases = parseDhcpLeases(await virsh(['net-dhcp-leases', net.libvirtName]).catch(() => ''));
      const addresses = macs.flatMap((mac) => {
        const ip = leases.get(mac);
        return ip ? [{ mac, ip }] : [];
      });
      const ip = found(addresses);
      if (ip) return ip;
    }
  } catch { /* give up */ }

  return reserve;
}

// ─── Power ────────────────────────────────────────────────────────────────────

/** Starts a VM, or lets one go on that QEMU paused: it does that when a disk has no room left to write to. */
export async function startVm(nameOrId: string): Promise<string> {
  const vm = await needVm(nameOrId);
  const trace: TraceEntry[] = [];
  if (vm.status === 'paused') await virsh(['resume', vm.id], trace);
  else await startDomain(vm.id, trace);
  return formatTrace(trace);
}

/**
 * What libvirt says when a NIC's network isn't there, in words. A NIC on a bridge fails one way,
 * and a NIC attached by the network's name two others: stopped, or gone altogether.
 */
export function explainMissingNetwork(raw: string, networks: readonly NetworkRef[]): string | null {
  const m = raw.match(/Cannot get interface MTU on '([^']+)'|network '([^']+)' is not active|no network with matching name '([^']+)'/);
  if (!m) return null;
  const libvirtName = m[2] ?? m[3];
  const bridge = m[1] ?? networks.find((n) => n.libvirtName === libvirtName)?.bridge;
  if (bridge) return `This VM has a NIC on ${bridge}, and that network is not running on this host. Check it on the Networks page, or remove the NIC.`;
  // Not one of VirtPilot's, so the Networks page has nothing to say about it.
  return m[2]
    ? `This VM has a NIC on the libvirt network ${libvirtName}, which is not running. Start it with virsh net-start ${libvirtName}, or remove the NIC.`
    : `This VM has a NIC on the libvirt network ${libvirtName}, which no longer exists on this host. Remove the NIC on its Network tab.`;
}

/** A VM with a device passed through has all of its memory pinned first, which takes minutes for a big one. */
const START_TIMEOUT = 10 * 60_000;

/**
 * Has a VM go on from the memory it was stopped with. libvirt does so by the definition it saved with
 * it, and if a snapshot was taken while the VM ran, that has the cached backing chain in it that
 * `startDomain` drops from the other one, so it dies of the same. libvirt can be handed one without:
 * its command to change the saved one fails on 10.0 with "Bad file descriptor" (measured).
 *
 * The memory is then ours to delete. libvirt does it only for a start of its own, and would go back to
 * it at the next one, on disks that have been written to since.
 */
async function goOnFromMemory({ id, name }: VmBasics, trace: TraceEntry[]): Promise<void> {
  const xml = await virsh(['managedsave-dumpxml', id, '--security-info']);
  const bare = stripBackingStores(xml);
  if (bare === xml) {
    await virsh(['start', id], trace, START_TIMEOUT);
    return;
  }
  // Never given up on, and looked at if it fails: once the guest runs, the memory has to go.
  const failed = await asFile(bare, (file) => virsh(['restore', `/var/lib/libvirt/qemu/save/${name}.save`, '--xml', file], trace, ALL_DAY)).then(() => null, (err: unknown) => err);
  if (failed && !isLive((await needVm(id)).status)) throw failed;
  await dropSavedMemory(id, trace).catch((err: unknown) => {
    const { status, error } = failureOf(err);
    throw new HttpError(status, `The VM is running again, but the memory it was saved with could not be deleted, and at its next start it would go back to that, on disks that have changed since. Run "virsh managedsave-remove ${name}" on the host before then. ${error}`, err);
  });
}

/** The same where VirtPilot was stopped between the two. */
export async function dropMemoryOfRunningVms(): Promise<void> {
  for (const { id, name, status } of await listDomains()) {
    if (!isLive(status)) continue;
    // Asked twice: of a VM being saved right now libvirt can say that it runs, and a moment later, in the same answer, that it is saved.
    const isLeft = async () => { const vm = await needVm(id); return isLive(vm.status) && vm.memorySaved === true; };
    try {
      if (await isLeft() && await isLeft()) await virsh(['managedsave-remove', id]);
    } catch (err) {
      console.warn(`[vm] ${name} runs, and the memory it was saved with is still there: ${failureOf(err).error}`);
    }
  }
}

/**
 * Every start VirtPilot makes goes through here. `holding` is for whoever holds the VM. `once`
 * changes the definition for this one run: libvirt starts it with the changed copy and keeps the
 * saved one as it is, so there is nothing to put back.
 *
 * First the cached backing chain is dropped from the saved definition. libvirt keeps one after a
 * disk-only snapshot, one level deep (overlay, then disk.qcow2), and on AppArmor hosts virt-aa-helper
 * builds the guest's file allowlist from that cache: the template underneath is left out and qemu
 * dies with "Permission denied" opening it. Without the cache libvirt reads the chain from the
 * images themselves.
 *
 * Then what would stop it is found first and said in words: storage that isn't there, and anything
 * VFIO would refuse. A failure that still comes is translated where it is known.
 */
export async function startDomain(vmUuid: string, trace: TraceEntry[], opts: { holding?: boolean; once?: (xml: string) => string } = {}): Promise<void> {
  const held = opts.holding ? undefined : heldBecause(vmUuid, 'start');
  if (held) throw conflict(`This VM can't start while ${held}.`);
  // Null if something has it that doesn't mind a start, which then looks after its disks.
  const release = opts.holding ? null : holdVm(vmUuid, 'it is starting', HOLD_FROM_CHANGE);
  try {
    await forgetCachedChain(vmUuid);
    // Up to 2.18.3 a disc that was ejected from a CD drive on USB left that there empty, and QEMU doesn't start with one.
    await changeDefinition(vmUuid, withNoneEmptyOnUsb, trace);
    await assertDisksReady(vmUuid);
    await deviceService.checkBeforeStart(vmUuid);
    const vm = await needVm(vmUuid);
    await getVmNics(vmUuid).then((nics) => ensureBridges(nics.map((n) => n.source))).catch(() => {});
    try {
      if (opts.once) await asFile(opts.once(await getWholeXml(vmUuid)), (file) => virsh(['create', file], trace, START_TIMEOUT));
      else if (vm.memorySaved && !isLive(vm.status)) await goOnFromMemory(vm, trace);
      else await virsh(['start', vmUuid], trace, START_TIMEOUT);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      const raw = String((err as { stderr?: string })?.stderr || (err instanceof Error ? err.message : err));
      const why = explainStorageFailure(raw) ?? await deviceService.explainStartFailure(err) ?? explainMissingNetwork(raw, await listNetworks());
      if (vm.memorySaved) {
        const { status, error } = failureOf(why ? conflict(why) : err);
        throw new HttpError(status, `${error} The VM was stopped with its memory saved, and can only go on from there with all it had then. To start it afresh instead, as if its power had been cut, run "virsh managedsave-remove ${vm.name}" on the host first.`, err);
      }
      if (why) throw conflict(why);
      throw err;
    }
  } finally {
    release?.();
  }
}

/** Starts a VM from its CD drive or its disk this once. */
export async function startVmBootOnce(nameOrId: string, device: 'cdrom' | 'hd'): Promise<string> {
  const vm = await needVm(nameOrId);
  if (isLive(vm.status)) throw conflict('The VM is running. Shut it down first: what it boots from is settled when it starts.');
  assertMemoryNotSaved(vm);
  // The cloud-init disc is in a drive too, and nothing boots from it.
  const order = orderForOnce(await readVmDisks(vm.id, 'saved'), device === 'cdrom' ? 'cdrom' : 'disk', isSeed);
  if (!order) throw conflict(device === 'cdrom' ? 'There is no disc in its CD drive to boot from. Insert one first.' : 'This VM has no disk to boot from.');
  const trace: TraceEntry[] = [];
  await startDomain(vm.id, trace, { once: (xml) => withBootOrder(xml, order) });
  return formatTrace(trace);
}

/**
 * Cuts a VM's power, and makes sure: one whose disk doesn't answer can be past stopping. Memory it was
 * stopped with goes as well, or its next start would go on from there.
 */
export async function powerOff(vmUuid: string, trace: TraceEntry[]): Promise<void> {
  if (isLive((await needVm(vmUuid)).status)) {
    const failed = await virsh(['destroy', vmUuid], trace, 120_000).then(() => null, (err: unknown) => err);
    if (isLive((await needVm(vmUuid)).status)) throw conflict(`The VM could not be stopped.${failed ? ` ${failureOf(failed).error}` : ''}`);
  }
  await dropSavedMemory(vmUuid, trace);
}

export async function stopVm(nameOrId: string, force = false): Promise<string> {
  const name = validateVmName(nameOrId);
  const trace: TraceEntry[] = [];
  if (force) await virsh(['destroy', name], trace, 120_000);
  else await virsh(['shutdown', name], trace);
  return formatTrace(trace);
}

export async function rebootVm(nameOrId: string): Promise<string> {
  const name = validateVmName(nameOrId);
  const trace: TraceEntry[] = [];
  await virsh(['reboot', name], trace);
  return formatTrace(trace);
}

export async function hardRebootVm(nameOrId: string): Promise<string> {
  const name = validateVmName(nameOrId);
  const trace: TraceEntry[] = [];
  await virsh(['reset', name], trace);
  return formatTrace(trace);
}

/**
 * Removes a VM from libvirt, running or not, its snapshots with it. Its disks are the caller's to delete
 * afterwards: `undefine --storage` takes the VM away first, and then says that it failed if one of them
 * can't be deleted. With `keepDisks` each ends up whole in one file before that, as what is in a layer
 * would be lost to whoever keeps the disk.
 */
export async function deleteVm(vmUuid: string, { keepDisks = false } = {}, trace: TraceEntry[] = []): Promise<void> {
  if (keepDisks) await assertNothingBuiltOn(vmUuid, await readVmDisks(vmUuid, 'saved'));
  const nvram = await nvramIsShared(vmUuid) ? '--keep-nvram' : '--nvram';
  await powerOff(vmUuid, trace);
  if (keepDisks && (await readVmDisks(vmUuid, 'saved')).some((disk) => layerTarget(disk.source, vmUuid))) await mergeEverything(vmUuid, trace);

  const flags = ['--snapshots-metadata', nvram, '--tpm'];
  // Incremental backups leave checkpoints on the domain, and libvirt refuses to
  // undefine a domain that still has checkpoint metadata unless told to drop it
  // — most visibly on a "keep the storage" delete, where nothing else clears
  // them. The flag arrived in libvirt 5.6, so fall back for older hosts rather
  // than making delete fail outright there.
  try {
    await virsh(['undefine', vmUuid, ...flags, '--checkpoints-metadata'], trace, 120_000);
  } catch (err) {
    if (!/unsupported option|unrecognized option|command 'undefine' doesn't support/i.test(String(err))) throw err;
    await virsh(['undefine', vmUuid, ...flags], trace, 120_000);
  }
}

// ─── NICs ─────────────────────────────────────────────────────────────────────

export async function attachNic(
  nameOrId: string,
  bridge: string,
  model = 'virtio',
  mac?: string,
  bandwidth?: { inboundKbps?: number; outboundKbps?: number },
  mtu?: number,
): Promise<string> {
  const name = validateVmName(nameOrId);
  const br = validateBridgeName(bridge);
  // Shared with the domain-XML builder — keep the check in one place so the
  // two callers can't drift apart.
  const nicModel = validateNicModel(model);
  const trace: TraceEntry[] = [];
  // Before anything changes: a rate limit refused after the attach would leave a NIC
  // on the VM that the caller believes failed.
  const inboundKbps = validateNonNegativeInt(bandwidth?.inboundKbps ?? 0, 100_000_000);
  const outboundKbps = validateNonNegativeInt(bandwidth?.outboundKbps ?? 0, 100_000_000);
  if (mtu && mac) {
    // attach-interface has no way to say the MTU. The rate limit goes in with it, so the
    // NIC either arrives whole or not at all.
    await asFile(buildInterfaceXml({ bridge: br, mac: validateMac(mac), model: nicModel, mtu, inboundKbps, outboundKbps }),
      (file) => virsh(['attach-device', name, file, '--persistent'], trace));
  } else {
    const args = ['attach-interface', name, 'bridge', br, '--model', nicModel];
    if (mac) {
      const m = validateMac(mac);
      args.push('--mac', m);
    }
    args.push('--persistent');
    await virsh(args, trace);
    if (mac && (inboundKbps || outboundKbps)) {
      try {
        await setNicBandwidth(name, mac, { inboundKbps, outboundKbps }, trace);
      } catch (err) {
        // By what was just attached: reading the NICs may be what failed.
        await virsh(['detach-interface', name, 'bridge', '--mac', validateMac(mac), '--persistent'], trace).catch(() => {});
        throw err;
      }
    }
  }

  return formatTrace(trace);
}

export async function detachNic(nameOrId: string, mac: string): Promise<string> {
  const name = validateVmName(nameOrId);
  const m = validateMac(mac);
  const trace: TraceEntry[] = [];
  // A NIC made outside VirtPilot may be of another type, and virsh wants the right one. It may
  // also be in only one of a running VM's definitions, where --persistent fails: on a saved one
  // after having removed it, on a live one with nothing done. A NIC called something else in
  // each definition, or on a different network in each, is taken from each in turn.
  const copies = (await getVmNics(name)).filter((n) => n.mac.toLowerCase() === m);
  const detach = (type: string | undefined, where: string) => virsh(['detach-interface', name, type ?? 'bridge', '--mac', m, where], trace);
  if (copies.length === 0) await detach('bridge', '--persistent');
  for (const nic of copies) {
    if (nic.savedType) {
      await detach(nic.savedType, '--config');
      await detach(nic.type, '--live');
    } else {
      await detach(nic.type, nic.onlyIn === 'saved' ? '--config' : nic.onlyIn === 'live' ? '--live' : '--persistent');
    }
  }
  return formatTrace(trace);
}

export async function setNicBandwidth(
  nameOrId: string,
  mac: string,
  bandwidth: { inboundKbps?: number; outboundKbps?: number },
  existingTrace?: TraceEntry[],
): Promise<string> {
  const name = validateVmName(nameOrId);
  const m = validateMac(mac);
  const inboundKbps = validateNonNegativeInt(bandwidth.inboundKbps ?? 0, 100_000_000);
  const outboundKbps = validateNonNegativeInt(bandwidth.outboundKbps ?? 0, 100_000_000);
  const trace = existingTrace ?? [];
  const state = await virsh(['domstate', name]);
  const status = parseStatus(state);
  const copies = (await getVmNics(name)).filter((n) => n.mac.toLowerCase() === m);
  // Not found counts as in both: libvirt says so if it isn't. A paused VM's NIC is as live as a running one's.
  const inLive = copies.length === 0 || copies.some((n) => n.onlyIn !== 'saved');
  const inSaved = copies.length === 0 || copies.some((n) => n.onlyIn !== 'live');
  const scope = [...((status === 'running' || status === 'paused') && inLive ? ['--live'] : []), ...(inSaved ? ['--config'] : [])];

  await virsh([
    'domiftune', name, m,
    '--inbound', String(inboundKbps),
    '--outbound', String(outboundKbps),
    ...scope,
  ], trace);
  return formatTrace(trace);
}

// ─── Autostart ────────────────────────────────────────────────────────────────

export async function setAutostart(nameOrId: string, enabled: boolean): Promise<string> {
  const name = validateVmName(nameOrId);
  const trace: TraceEntry[] = [];
  await virsh(enabled ? ['autostart', name] : ['autostart', '--disable', name], trace);
  return formatTrace(trace);
}

// ─── Resource editing (CPU + RAM) ─────────────────────────────────────────────

export async function updateVmResources(nameOrId: string, cpusRaw: unknown, memoryMbRaw: unknown): Promise<string> {
  const name = validateVmName(nameOrId);
  const cpus = validatePositiveInt(cpusRaw, 1024, 'number of CPUs');
  const memoryMb = validatePositiveInt(memoryMbRaw, 8 * 1024 * 1024, 'memory size');
  if (memoryMb < 64) throw badRequest('A VM needs at least 64 MB of memory.');
  const kib = memoryMb * 1024;
  const trace: TraceEntry[] = [];
  await changeDefinition(name, (xml) => xml
    .replace(/<vcpu\b[^>]*>\d+<\/vcpu>/, `<vcpu placement="static">${cpus}</vcpu>`)
    .replace(/<memory unit=['"]KiB['"]>\d+<\/memory>/, `<memory unit="KiB">${kib}</memory>`)
    .replace(/<currentMemory unit=['"]KiB['"]>\d+<\/currentMemory>/, `<currentMemory unit="KiB">${kib}</currentMemory>`), trace);
  return formatTrace(trace);
}

// ─── Per-VM metrics ───────────────────────────────────────────────────────────

const vmStatsPrev = new Map<string, {
  timestamp: number;
  cpuTimeNs: number;
  blockRdBytes: number;
  blockWrBytes: number;
  netRxBytes: number;
  netTxBytes: number;
}>();
const vmStatsHistory = new Map<string, VmStatsSample[]>();
const VM_STATS_HISTORY = 30;
const VM_STATS_GAP_MS = 30_000;

function parseDomStats(out: string): Map<string, number> {
  const result = new Map<string, number>();
  for (const line of out.split('\n')) {
    const m = line.match(/^\s*([a-z0-9_.]+)=(\d+)\s*$/);
    if (m) result.set(m[1], parseInt(m[2], 10));
  }
  return result;
}

export async function getVmStats(nameOrId: string): Promise<VmStatsResponse | null> {
  const name = validateVmName(nameOrId);
  try {
    // Not with --block, for which libvirt opens the disks of a VM that is off, and on a share that has
    // stopped answering never comes back. domblkstat asks QEMU, and knows no VM without one.
    const [out, disks] = await virshBatch([['domstats', name, '--state', '--cpu-total', '--balloon', '--vcpu', '--interface'], ['domblkstat', name]]);
    if (out === null || disks === null) return null;
    const s = parseDomStats(out);

    const get = (k: string) => s.get(k) ?? 0;
    const cpuTimeNs = get('cpu.time');
    const vcpuCount = get('vcpu.current') || get('vcpu.maximum') || 1;
    const mem = guestMemory(s);

    const blockRdBytes = Number(disks.match(/\brd_bytes (\d+)/)?.[1] ?? 0);
    const blockWrBytes = Number(disks.match(/\bwr_bytes (\d+)/)?.[1] ?? 0);

    const netCount = get('net.count');
    let netRxBytes = 0;
    let netTxBytes = 0;
    for (let i = 0; i < netCount; i++) {
      netRxBytes += get(`net.${i}.rx.bytes`);
      netTxBytes += get(`net.${i}.tx.bytes`);
    }

    const now = Date.now();
    const prev = vmStatsPrev.get(name);
    vmStatsPrev.set(name, { timestamp: now, cpuTimeNs, blockRdBytes, blockWrBytes, netRxBytes, netTxBytes });

    let cpuPercent = 0;
    let diskReadBps = 0;
    let diskWriteBps = 0;
    let netRxBps = 0;
    let netTxBps = 0;

    if (prev) {
      const dt = (now - prev.timestamp) / 1000;
      if (dt > 0) {
        const maxCpuNs = dt * vcpuCount * 1e9;
        cpuPercent = Math.min(100, Math.max(0, ((cpuTimeNs - prev.cpuTimeNs) / maxCpuNs) * 100));
        diskReadBps = Math.max(0, (blockRdBytes - prev.blockRdBytes) / dt);
        diskWriteBps = Math.max(0, (blockWrBytes - prev.blockWrBytes) / dt);
        netRxBps = Math.max(0, (netRxBytes - prev.netRxBytes) / dt);
        netTxBps = Math.max(0, (netTxBytes - prev.netTxBytes) / dt);
      }
    }

    const sample: VmStatsSample = {
      timestamp: now,
      cpuPercent: Math.round(cpuPercent * 10) / 10,
      memUsedMb: mem.usedMb,
      memTotalMb: mem.totalMb,
      memSource: mem.source,
      diskReadBps,
      diskWriteBps,
      netRxBps,
      netTxBps,
      vcpuCount,
    };

    // An open page asks every three seconds. One that is opened again later starts its chart over,
    // which would draw a line across the time between.
    for (const [vm, samples] of vmStatsHistory) {
      if (now - samples[samples.length - 1].timestamp > VM_STATS_GAP_MS) vmStatsHistory.delete(vm);
    }
    const hist = vmStatsHistory.get(name) ?? [];
    hist.push(sample);
    if (hist.length > VM_STATS_HISTORY) hist.shift();
    vmStatsHistory.set(name, hist);

    return { current: sample, history: [...hist] };
  } catch {
    return null;
  }
}
