import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import { config } from '../config.js';
import { getNetwork, ipInCidr, listNetworks, parseCidr, enumerateUsableIps, NetworkError } from './networkService.js';
import { tokeniseIptablesRule, reassertForwardJumps } from './firewallService.js';
import { findVm } from './domain.js';
import { changingDefinitions, plainError } from './libvirtBridge.js';
import { run, runSafe, virsh } from './safeExec.js';
import { parseDhcpLeases, parseKeptAddresses } from '../lib/vmAddresses.js';
import {
  validateVmUuid,
  validateMac,
  validateIpv4,
  validateBridgeName,
  validateNicName,
  validatePort,
  validateProtocol,
} from '../lib/validate.js';
import { badRequest, notFound } from '../lib/httpError.js';
import { readJsonList, writeJsonList } from '../lib/jsonFile.js';
import { hostListensOn, parseListeners } from '../lib/listeners.js';

export interface PortForward {
  id: string;
  networkId: string;
  vmUuid: string;
  mac: string;
  vmIp: string;
  protocol: 'tcp' | 'udp';
  hostPort: number;
  vmPort: number;
  description?: string;
  createdAt: string;
  /**
   * Ingress match (`-i vpN` / `! -i vpN`) the DNAT rule was actually installed
   * with. Pinned at add time because `-C` and `-D` must reproduce the exact
   * same vector; re-deriving it later can yield a different — or empty — match.
   * Absent on records written by older builds.
   */
  ingressMatch?: string[];
  /**
   * Whether the guest sees connections as coming from the network's gateway, so it answers on this
   * NIC whatever its default route is. Otherwise it answers by its default route, and on any NIC
   * but that one the reply leaves by the wrong NIC and libvirt refuses it. The guest no longer sees
   * the client's address. Undefined on a record from before this: off, as it was. A guest relying on
   * the client's address, with policy routing of its own, mustn't have it changed under it.
   */
  sourceNat?: boolean;
}

export interface DhcpReservation {
  networkId: string;
  libvirtName: string;
  mac: string;
  ip: string;
  vmUuid: string;
  createdAt: string;
  /** Somebody locked this address ("Lock IP"), so it stays when the last forward to it goes. */
  locked?: boolean;
}

// A forward's record, its reservation and its rules change together, around slow libvirt calls.
// One at a time, or two overlapping lose a record, or bring back one just deleted.
let forwardChanges: Promise<unknown> = Promise.resolve();
function oneChangeAtATime<T>(change: () => Promise<T>): Promise<T> {
  const run = forwardChanges.then(change, change);
  forwardChanges = run.catch(() => {});
  return run;
}

const forwardsPath = () => path.join(config.storageRoot, 'port-forwards.json');
const reservationsPath = () => path.join(config.storageRoot, 'dhcp-reservations.json');

async function readForwards(): Promise<PortForward[]> {
  return (await readJsonList(forwardsPath())) as PortForward[];
}

// Whole or not at all: half a file reads as no forwards, and the firewall's check goes by this list.
function writeForwards(forwards: PortForward[]): Promise<void> {
  return writeJsonList(forwardsPath(), forwards);
}

async function readReservations(): Promise<DhcpReservation[]> {
  return (await readJsonList(reservationsPath())) as DhcpReservation[];
}

function writeReservations(reservations: DhcpReservation[]): Promise<void> {
  return writeJsonList(reservationsPath(), reservations);
}

function ipToNum(ip: string): number {
  const p = ip.split('.').map(Number);
  return ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0;
}

// ARP first, then the network's own lease table, the same places the VM's Network tab
// reads: "Lock IP" has to pin the address it is showing, not pick another.
async function resolveCurrentVmIp(vmUuid: string, mac: string, libvirtName: string): Promise<string | null> {
  try {
    const stdout = await virsh(['domifaddr', validateVmUuid(vmUuid), '--source', 'arp']);
    for (const line of stdout.split('\n')) {
      if (line.toLowerCase().includes(mac.toLowerCase())) {
        const m = line.match(/(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})/);
        if (m) return m[1];
      }
    }
  } catch {}
  try {
    return parseDhcpLeases(await virsh(['net-dhcp-leases', libvirtName])).get(mac.toLowerCase()) ?? null;
  } catch {}
  return null;
}

async function virshNetUpdate(libvirtName: string, op: 'add' | 'delete', xml: string): Promise<void> {
  // libvirtName is generated server-side as `virtpilot-<uuid8>` but we still
  // restrict it to the libvirt-allowed character set.
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(libvirtName)) throw new Error('Invalid libvirt network name');
  const tmpFile = path.join(os.tmpdir(), `virtpilot-host-${randomUUID()}.xml`);
  await fs.writeFile(tmpFile, xml, 'utf8');
  try {
    await changingDefinitions(() => virsh(['net-update', libvirtName, op, 'ip-dhcp-host', tmpFile, '--live', '--config'])
      .catch(() => virsh(['net-update', libvirtName, op, 'ip-dhcp-host', tmpFile, '--config'])));
  } finally {
    await fs.unlink(tmpFile).catch(() => {});
  }
}

// Returns the reserved IP plus whether *this* call created the reservation.
// Callers that roll back on failure must only release what they created: the
// operator may have pinned the IP themselves via "Lock IP", and that lease is
// not ours to throw away.
async function ensureReservation(
  networkId: string,
  vmUuid: string,
  macRaw: string,
  lock = false,
): Promise<{ ip: string; created: boolean }> {
  const mac = validateMac(macRaw);
  const network = await getNetwork(networkId);
  if (!network || network.type !== 'nat' || !network.libvirtName) {
    throw new NetworkError('Port forwards are only supported on NAT networks');
  }

  // Ahead of any reservation already held, which says only that a NIC was here once. A forward
  // for anything else would send traffic to an address that isn't this VM's.
  const nic = (await (await import('./vmService.js')).getVmNics(vmUuid)).find((n) => n.mac.toLowerCase() === mac && n.source === network.bridge);
  if (!nic) throw new NetworkError(`This VM has no NIC with MAC ${mac} on ${network.name}.`);
  // Gone at the VM's next start, leaving what was made for it with no row to remove it from.
  if (nic.onlyIn === 'live') throw new NetworkError("This NIC is only on the VM until its next start, so it can't have a port forward or a locked IP.", 409);

  const reservations = await readReservations();
  const existing = reservations.find((r) => r.networkId === networkId && r.mac === mac);
  if (existing) {
    // With no forward on it, somebody locked it, which versions before 2.18.4 didn't write down. And a VM
    // that virsh defined again under another UUID has the same NIC.
    const locked = existing.locked || lock || !(await readForwards()).some(isFor(existing));
    if (locked !== !!existing.locked || existing.vmUuid !== vmUuid) {
      await writeReservations(reservations.map((r) => (r === existing ? { ...r, vmUuid, ...(locked && { locked }) } : r)));
    }
    return { ip: existing.ip, created: false };
  }

  const { first } = parseCidr(network.cidr);
  const firstNum = ipToNum(first);
  const dhcpStartNum = network.gateway === first ? firstNum + 1 : firstNum;

  // Another VM's lease isn't free. A NIC with no address of its own, such as a stopped VM's,
  // would be given it, and the forward would land on that VM.
  const leases = parseDhcpLeases(await virsh(['net-dhcp-leases', network.libvirtName]).catch(() => ''));
  // Nor is one that libvirt keeps for a NIC without a record here, as somebody told it to with virsh: it
  // refuses the same address, or the same NIC, a second time.
  const kept = parseKeptAddresses(await virsh(['net-dumpxml', '--inactive', network.libvirtName]).catch(() => ''));
  const already = kept.find((host) => host.mac === mac && ipInCidr(host.ip, network.cidr))?.ip;
  const takenIps = new Set([
    network.gateway,
    ...reservations.filter((r) => r.networkId === networkId).map((r) => r.ip),
    ...kept.map((host) => host.ip),
    ...[...leases].filter(([leasedTo]) => leasedTo !== mac).map(([, ip]) => ip),
  ]);

  const currentIp = await resolveCurrentVmIp(vmUuid, mac, network.libvirtName);
  // ARP knows a MAC whatever network it is on: a NIC moved here for its next start still has
  // an address on the last one.
  const available = already ?? ((currentIp && ipInCidr(currentIp, network.cidr) && !takenIps.has(currentIp))
    ? currentIp
    : (() => {
        const usable = enumerateUsableIps(network.cidr);
        return usable.find((ip) => !takenIps.has(ip) && ipToNum(ip) >= dhcpStartNum) ?? null;
      })());

  if (!available) {
    throw new NetworkError('No free IP addresses available in this NAT network for a DHCP reservation', 409);
  }

  // Build the XML using only validated values — no string interpolation of raw
  // user input.
  const safeIp = validateIpv4(available);
  if (!already) await virshNetUpdate(network.libvirtName, 'add', `<host mac='${mac}' ip='${safeIp}'/>`);

  const reservation: DhcpReservation = {
    networkId,
    libvirtName: network.libvirtName,
    mac,
    ip: available,
    vmUuid,
    createdAt: new Date().toISOString(),
    ...(lock && { locked: true }),
  };
  await writeReservations([...reservations, reservation]);
  return { ip: available, created: true };
}

/** Whether a forward sends traffic to this address. */
const isFor = (r: DhcpReservation) => (f: PortForward): boolean => f.networkId === r.networkId && f.mac === r.mac;

/**
 * Gives addresses back to their networks. One that a forward still sends traffic to stays, and from then on it
 * is there for that forward alone: with a VM or a NIC gone, that is another VM's with the same MAC. What libvirt
 * wouldn't let go keeps its record.
 */
async function releaseReservations(match: (r: DhcpReservation) => boolean): Promise<{ gone: Set<DhcpReservation>; failures: unknown[] }> {
  const reservations = await readReservations();
  const forwards = await readForwards();
  const gone = new Set<DhcpReservation>();
  const failures: unknown[] = [];
  const handedOver = new Map<DhcpReservation, DhcpReservation>();
  for (const r of reservations.filter(match)) {
    const forward = forwards.find(isFor(r));
    if (forward) {
      if (r.locked || r.vmUuid !== forward.vmUuid) handedOver.set(r, { ...r, vmUuid: forward.vmUuid, locked: undefined });
      continue;
    }
    try {
      await virshNetUpdate(r.libvirtName, 'delete', `<host mac='${r.mac}' ip='${r.ip}'/>`);
      gone.add(r);
    } catch (err) {
      if (/locate a matching dhcp host entry|no network with matching name/i.test(plainError(err))) gone.add(r);
      else failures.push(err);
    }
  }
  if (gone.size > 0 || handedOver.size > 0) {
    await writeReservations(reservations.filter((r) => !gone.has(r)).map((r) => handedOver.get(r) ?? r));
  }
  return { gone, failures };
}

/** What a forward held goes with the last one to it. What somebody locked stays. */
async function releaseReservationIfUnused(networkId: string, mac: string): Promise<void> {
  await releaseReservations((r) => r.networkId === networkId && r.mac === mac && !r.locked);
}

// Looks up the friendly VM name for a given UUID. Used solely for human-readable
// error messages — never as an authentication or routing key.
async function lookupVmName(vmUuid: string): Promise<string> {
  // Lazy import to avoid a circular dependency between portForwardService and
  // vmMetaService at module load time.
  const meta = await (await import('./vmMetaService.js')).getVmMeta(vmUuid);
  return meta?.name ?? vmUuid;
}

// Every invocation waits up to 5s for the xtables lock — libvirt and the
// firewall service drive iptables on the same host.
const WAIT = ['-w', '5'];

// PREROUTING sees packets arriving on the vpN guest bridges as well as from
// the outside world, so a DNAT matched on --dport alone silently rewrites
// every other guest's outbound connections to that port. Pin the rule to the
// host's WAN interface, resolved once from the default route — the answer is
// cached because the -A, -C and -D argument vectors must stay identical.
let wanIface: Promise<string | null> | null = null;

function resolveWanIface(): Promise<string | null> {
  if (!wanIface) wanIface = (async () => {
    const out = await runSafe('ip', ['route', 'show', 'default']);
    const m = out?.match(/\bdev\s+(\S+)/);
    try {
      if (m) return validateNicName(m[1]);
    } catch { /* unusable interface name — fall through to the bridge exclusion */ }
    console.warn('[port-forward] Could not determine the WAN interface - falling back to excluding the guest bridge on DNAT rules');
    return null;
  })();
  return wanIface;
}

/**
 * A forward catches a connection before the host sees it, so one on a port the host uses takes
 * that service away, for good, as it is put back at every start. On 22 that is SSH, and on
 * VirtPilot's own port the dashboard the forward could be deleted in. Refused too if the host's
 * ports can't be read.
 */
async function refuseIfHostListens(protocol: 'tcp' | 'udp', port: number): Promise<void> {
  const iface = await resolveWanIface();
  const [sockets, addresses] = await Promise.all([
    run('ss', ['-H', '-l', '-n', protocol === 'tcp' ? '-t' : '-u'], { timeout: 10_000 }),
    run('ip', ['-4', '-o', 'addr', 'show', ...(iface ? ['dev', iface] : [])], { timeout: 10_000 }),
  ]).catch(() => { throw new NetworkError("Could not read which ports this host uses itself, so the forward wasn't made. Try again.", 500); });
  const own = [...addresses.matchAll(/\binet (\d{1,3}(?:\.\d{1,3}){3})\//g)].map((m) => m[1]).filter((ip) => !ip.startsWith('127.'));
  if (!hostListensOn(parseListeners(sockets), port, { iface, addresses: own })) return;
  throw new NetworkError(`${protocol.toUpperCase()} port ${port} is in use by this host itself, and a forward would take it over. Choose another host port.`, 409);
}

// Restricts a DNAT rule to traffic that did not originate on a guest bridge.
// Never returns an empty vector: falling through to [] used to produce a `-D`
// that omitted the ingress match, so it failed to match the live rule while the
// record was removed from port-forwards.json — orphaning the DNAT forever with
// nothing left able to find it. Better to fail the operation loudly.
async function resolveIngressMatch(fwd: PortForward): Promise<string[]> {
  const wan = await resolveWanIface();
  if (wan) return ['-i', wan];
  // Without a default route we can't name the WAN side, so settle for the
  // weaker guarantee: never match traffic coming from this forward's own
  // guest bridge.
  const network = await getNetwork(fwd.networkId);
  if (network?.bridge) return ['!', '-i', validateBridgeName(network.bridge)];
  throw new Error(
    `Cannot determine the ingress interface for port forward ${fwd.id}: the host has no default route and network ${fwd.networkId} is unknown. Refusing to build a DNAT rule that would not match the live one.`
  );
}

// The match this forward's rule was actually installed with, if the record
// carries one. Re-validated because it round-trips through JSON on disk.
function storedIngressMatch(fwd: PortForward): string[] | null {
  const stored = fwd.ingressMatch;
  if (!Array.isArray(stored) || stored.length === 0) return null;
  if (stored.length === 2 && stored[0] === '-i') return ['-i', validateNicName(stored[1])];
  if (stored.length === 3 && stored[0] === '!' && stored[1] === '-i') {
    return ['!', '-i', validateBridgeName(stored[2])];
  }
  throw new Error(`Port forward ${fwd.id} has an unrecognised stored ingress match`);
}

async function natRuleArgs(fwd: PortForward, op: '-A' | '-D' | '-C'): Promise<string[]> {
  // All values were validated when the forward was created and persisted, but
  // re-validate at every shell boundary so a tampered JSON file can't smuggle
  // shell metacharacters back in.
  const proto = validateProtocol(fwd.protocol);
  if (proto !== 'tcp' && proto !== 'udp') throw new Error('Only tcp/udp supported');
  const hostPort = validatePort(fwd.hostPort);
  const vmPort = validatePort(fwd.vmPort);
  const vmIp = validateIpv4(fwd.vmIp);
  if (!/^[A-Za-z0-9._-]+$/.test(fwd.id)) throw new Error('Invalid forward id');
  return [
    ...WAIT,
    '-t', 'nat',
    op, 'PREROUTING',
    // Prefer whatever was pinned when the rule went in — the -A, -C and -D
    // vectors have to stay byte-identical.
    ...(storedIngressMatch(fwd) ?? await resolveIngressMatch(fwd)),
    '-p', proto,
    '--dport', String(hostPort),
    '-j', 'DNAT',
    '--to-destination', `${vmIp}:${vmPort}`,
    '-m', 'comment', '--comment', `virtpilot-${fwd.id}`,
  ];
}

/**
 * The FORWARD ACCEPT that lets the DNAT'd packet actually reach the guest.
 *
 * Must be *inserted*, never appended. libvirt puts its own jumps at the top of
 * FORWARD, and the chain they lead to ends with
 * `-o <bridge> -j REJECT --reject-with icmp-port-unreachable`. An appended rule
 * sits below that, so the packet is rejected before it is ever consulted — the
 * DNAT rule counts hits, nothing reaches the guest, and the caller sees
 * "connection refused". Every port forward onto a managed NAT network was dead
 * on arrival because of it.
 */
function forwardRuleArgs(fwd: PortForward, op: '-I' | '-D' | '-C'): string[] {
  const proto = validateProtocol(fwd.protocol);
  if (proto !== 'tcp' && proto !== 'udp') throw new Error('Only tcp/udp supported');
  const vmPort = validatePort(fwd.vmPort);
  const vmIp = validateIpv4(fwd.vmIp);
  if (!/^[A-Za-z0-9._-]+$/.test(fwd.id)) throw new Error('Invalid forward id');
  return [
    ...WAIT,
    op, 'FORWARD',
    '-d', vmIp,
    '-p', proto,
    '--dport', String(vmPort),
    '-j', 'ACCEPT',
    '-m', 'comment', '--comment', `virtpilot-${fwd.id}`,
  ];
}

// After the client's address has been seen by the firewall, which is in FORWARD: rules with a
// source go on working. Only connections this host translated: --ctstate DNAT leaves anyone else
// talking to that port alone.
async function sourceNatArgs(fwd: PortForward, op: '-A' | '-C'): Promise<string[]> {
  const network = await getNetwork(fwd.networkId);
  if (!network?.gateway) throw new Error(`Network ${fwd.networkId} has no gateway to answer through`);
  const proto = validateProtocol(fwd.protocol);
  if (proto !== 'tcp' && proto !== 'udp') throw new Error('Only tcp/udp supported');
  if (!/^[A-Za-z0-9._-]+$/.test(fwd.id)) throw new Error('Invalid forward id');
  return [
    ...WAIT,
    '-t', 'nat',
    op, 'POSTROUTING',
    '-o', validateBridgeName(network.bridge),
    '-d', validateIpv4(fwd.vmIp),
    '-p', proto,
    '--dport', String(validatePort(fwd.vmPort)),
    '-m', 'conntrack', '--ctstate', 'DNAT',
    '-j', 'SNAT', '--to-source', validateIpv4(network.gateway),
    '-m', 'comment', '--comment', `virtpilot-${fwd.id}`,
  ];
}

async function addSourceNat(fwd: PortForward): Promise<void> {
  if (!fwd.sourceNat) return;
  if ((await runSafe('iptables', await sourceNatArgs(fwd, '-C'))) === null) await run('iptables', await sourceNatArgs(fwd, '-A'));
}

async function addIptablesRules(fwd: PortForward): Promise<void> {
  // Resolve the ingress match once and pin it to the record, so a later -C/-D
  // reproduces exactly the vector we are about to install even if the default
  // route or the network has changed underneath us in the meantime. Refreshed
  // on every add, which keeps the stored value honest: applyAllRules re-adds
  // every rule at startup, right after reconcileNatRules has cleared the table.
  fwd.ingressMatch = await resolveIngressMatch(fwd);

  await addSourceNat(fwd);
  const [natExists, fwdExists] = await Promise.all([
    runSafe('iptables', await natRuleArgs(fwd, '-C')).then((r) => r !== null),
    runSafe('iptables', forwardRuleArgs(fwd, '-C')).then((r) => r !== null),
  ]);
  if (!natExists) await run('iptables', await natRuleArgs(fwd, '-A'));
  if (!fwdExists) await run('iptables', forwardRuleArgs(fwd, '-I'));

  // Our ACCEPT went in at the head of FORWARD, which would place it above this
  // VM's firewall chain. The firewall is the policy — put its jumps back on
  // top so the outcome doesn't depend on the order the operator happened to
  // configure the two features in.
  await reassertForwardJumps(fwd.vmUuid, fwd.vmIp);
}

// Belt and braces: delete every PREROUTING rule still carrying this forward's
// comment tag, whatever vector it was installed with. A rule we can no longer
// reproduce exactly would otherwise stay live forever once its record is gone.
async function deleteTaggedNatRules(id: string, chains: readonly string[] = ['PREROUTING', 'POSTROUTING']): Promise<void> {
  if (!/^[A-Za-z0-9._-]+$/.test(id)) throw new Error('Invalid forward id');
  const tag = `virtpilot-${id}`;
  for (const chain of chains) {
    const dump = await runSafe('iptables', [...WAIT, '-t', 'nat', '-S', chain]);
    for (const line of (dump ?? '').split('\n')) {
      const tokens = tokeniseIptablesRule(line.trim());
      if (tokens[0] !== '-A' || tokens[1] !== chain) continue;
      const commentIdx = tokens.indexOf('--comment');
      if (commentIdx === -1 || tokens[commentIdx + 1] !== tag) continue;
      await runSafe('iptables', [...WAIT, '-t', 'nat', '-D', ...tokens.slice(1)]);
    }
  }
}

async function removeIptablesRules(fwd: PortForward): Promise<void> {
  // Try the pinned vector first, then sweep by comment. Older records carry no
  // pinned match, and resolving one can now throw (no default route and no
  // network) — the sweep is what guarantees we never leave an orphan behind.
  try {
    await runSafe('iptables', await natRuleArgs(fwd, '-D'));
  } catch (err) {
    console.warn(`[port-forward] Could not rebuild the DNAT vector for ${fwd.id}; falling back to a comment sweep:`, err);
  }
  await deleteTaggedNatRules(fwd.id);
  await runSafe('iptables', forwardRuleArgs(fwd, '-D'));
}

export async function listPortForwards(networkId?: string): Promise<PortForward[]> {
  const forwards = await readForwards();
  return networkId ? forwards.filter((f) => f.networkId === networkId) : forwards;
}

export async function getPortForwardsForVm(vmUuid: string): Promise<PortForward[]> {
  const forwards = await readForwards();
  return forwards.filter((f) => f.vmUuid === vmUuid);
}

interface NewForward {
  networkId: string;
  vmUuid: string;
  mac: string;
  protocol: 'tcp' | 'udp';
  hostPort: number;
  vmPort: number;
  description?: string;
  /** Left out: on for any NIC but the VM's first, whose replies would leave by another. */
  sourceNat?: boolean;
}

// The NIC a guest's default route is on, as far as this host can tell: the one marked primary when
// the VM was made, otherwise the first.
async function isFirstNic(vmUuid: string, mac: string): Promise<boolean> {
  const primary = (await (await import('./vmMetaService.js')).getVmMeta(vmUuid))?.networks?.find((n) => n.isPrimary)?.mac;
  if (primary) return primary.toLowerCase() === mac;
  const nics = await (await import('./vmService.js')).getVmNics(vmUuid);
  return (nics.find((n) => n.onlyIn !== 'saved') ?? nics[0])?.mac.toLowerCase() === mac;
}

export function createPortForward(opts: NewForward): Promise<PortForward> {
  return oneChangeAtATime(() => createPortForwardNow(opts));
}

async function createPortForwardNow(opts: NewForward): Promise<PortForward> {
  const vmUuid = validateVmUuid(opts.vmUuid);
  const mac = validateMac(opts.mac);
  const protocol = validateProtocol(opts.protocol);
  if (protocol !== 'tcp' && protocol !== 'udp') throw badRequest('Only tcp and udp can be forwarded.');
  const hostPort = validatePort(opts.hostPort);
  const vmPort = validatePort(opts.vmPort);

  const forwards = await readForwards();
  const conflict = forwards.find((f) => f.hostPort === hostPort && f.protocol === protocol);
  if (conflict) {
    const conflictName = await lookupVmName(conflict.vmUuid);
    throw new NetworkError(`Host port ${hostPort}/${protocol} is already forwarded to VM "${conflictName}"`, 409);
  }
  await refuseIfHostListens(protocol, hostPort);

  const { ip: vmIp, created: reservationCreated } = await ensureReservation(opts.networkId, vmUuid, mac);
  const sourceNat = typeof opts.sourceNat === 'boolean' ? opts.sourceNat : !(await isFirstNic(vmUuid, mac));

  const forward: PortForward = {
    id: randomUUID(),
    networkId: opts.networkId,
    vmUuid,
    mac,
    vmIp,
    protocol,
    hostPort,
    vmPort,
    description: opts.description,
    createdAt: new Date().toISOString(),
    sourceNat,
  };

  try {
    await addIptablesRules(forward);
    await writeForwards([...forwards, forward]);
  } catch (err) {
    // The DNAT rule may already be live while the record never reached
    // port-forwards.json — nothing in the product could ever remove it again.
    // Undo the rules, and the reservation only if this call took it out: an
    // operator who pinned the IP with "Lock IP" beforehand must keep their
    // lease, and releaseReservationIfUnused only guards against other forwards.
    await removeIptablesRules(forward).catch(() => {});
    if (reservationCreated) {
      await releaseReservationIfUnused(forward.networkId, forward.mac).catch(() => {});
    }
    throw err;
  }
  return forward;
}

/** Changes whether the guest sees the gateway or the client, for connections from now on. */
export function setForwardSourceNat(id: string, sourceNat: boolean): Promise<PortForward> {
  return oneChangeAtATime(async () => {
    const forwards = await readForwards();
    const forward = forwards.find((f) => f.id === id);
    if (!forward) throw notFound('That port forward is not there any more.');
    forward.sourceNat = sourceNat;
    if (sourceNat) await addSourceNat(forward);
    else await deleteTaggedNatRules(forward.id, ['POSTROUTING']);
    await writeForwards(forwards);
    return forward;
  });
}

export function deletePortForward(id: string): Promise<void> {
  return oneChangeAtATime(async () => {
    const forwards = await readForwards();
    const forward = forwards.find((f) => f.id === id);
    if (!forward) throw notFound('That port forward is not there any more.');

    await removeIptablesRules(forward);
    await writeForwards(forwards.filter((f) => f.id !== id));
    await releaseReservationIfUnused(forward.networkId, forward.mac);
  });
}

async function deleteForwardsWhere(match: (f: PortForward) => boolean): Promise<void> {
  const forwards = await readForwards();
  const mine = forwards.filter(match);
  if (mine.length === 0) return;
  for (const fwd of mine) {
    await removeIptablesRules(fwd);
  }
  await writeForwards(forwards.filter((f) => !match(f)));
  for (const fwd of mine) {
    await releaseReservationIfUnused(fwd.networkId, fwd.mac);
  }
}

/**
 * With a VM or a NIC gone, its forwards and any address locked for it have no use, and nothing left in
 * the dashboard to remove them by: their list is drawn per NIC. The DNAT rule would stay live,
 * the host port taken, the address out of the pool for good, and the network undeletable.
 */
export function deletePortForwardsForVm(vmUuid: string): Promise<void> {
  return oneChangeAtATime(async () => {
    await deleteForwardsWhere((f) => f.vmUuid === vmUuid);
    await releaseReservations((r) => r.vmUuid === vmUuid);
  });
}

export function deletePortForwardsForNic(vmUuid: string, macRaw: string): Promise<void> {
  const mac = validateMac(macRaw);
  return oneChangeAtATime(async () => {
    await deleteForwardsWhere((f) => f.vmUuid === vmUuid && f.mac.toLowerCase() === mac);
    await releaseReservations((r) => r.vmUuid === vmUuid && r.mac === mac);
  });
}

/**
 * For a network about to go, with no VM left on it: whatever is left on it belongs to a NIC
 * that has gone. Ahead of the network, as a DNAT rule is built from the network's bridge, and
 * once that has gone nothing can construct the matching `-D`.
 */
export function deletePortForwardsForNetwork(networkId: string): Promise<void> {
  return oneChangeAtATime(async () => {
    await deleteForwardsWhere((f) => f.networkId === networkId);
    await releaseReservations((r) => r.networkId === networkId);
  });
}

export function reserveVmIp(networkId: string, vmUuid: string, mac: string): Promise<string> {
  return oneChangeAtATime(async () => (await ensureReservation(networkId, vmUuid, mac, true)).ip);
}

/** Undoes that. The VM keeps the address until its lease runs out. */
export function unlockVmIp(vmUuid: string, macRaw: string): Promise<string> {
  const mac = validateMac(macRaw);
  const isIt = (r: DhcpReservation) => r.vmUuid === vmUuid && r.mac === mac;
  return oneChangeAtATime(async () => {
    const locked = (await readReservations()).filter(isIt);
    if (locked.length === 0) throw notFound('This address is not locked any more.');
    const forwards = await readForwards();
    if (locked.some((r) => forwards.some(isFor(r)))) throw new NetworkError('A port forward sends traffic to this address, so it stays reserved. Delete the port forward first.', 409);
    const { failures } = await releaseReservations(isIt);
    if (failures.length > 0) throw failures[0];
    return locked.map((r) => r.ip).join(', ');
  });
}

/**
 * Called once libvirt answers. Before 2.18.4 the address locked for a VM stayed taken for good when the VM
 * was deleted, and one undefined with another tool still leaves its own. Only for what libvirt says it has no
 * record of, and not while a forward is there, which its network's page shows.
 */
export async function dropReservationsOfMissingVms(): Promise<void> {
  const missing = new Set<string>();
  for (const vmUuid of new Set((await readReservations()).map((r) => r.vmUuid))) {
    if ((await findVm(vmUuid).catch(() => undefined)) === null) missing.add(vmUuid);
  }
  if (missing.size === 0) return;
  // One that was defined again under another UUID still has its NIC. And a libvirt that doesn't have the
  // network either has lost its definitions, or hasn't been given them back yet.
  const vms = await (await import('./vmService.js')).listVmsWithNics(await listNetworks());
  const inUse = new Set(vms.flatMap((vm) => vm.nics.map((nic) => nic.mac.toLowerCase())));
  const networks = new Set((await virsh(['net-list', '--all', '--name'])).split('\n').map((name) => name.trim()));
  const { gone } = await oneChangeAtATime(() => releaseReservations((r) => missing.has(r.vmUuid) && !inUse.has(r.mac) && networks.has(r.libvirtName)));
  if (gone.size > 0) console.log(`[network] Freed the locked addresses of ${new Set([...gone].map((r) => r.vmUuid)).size} VM(s) that no longer exist`);
}

export async function getReservationsForVm(vmUuid: string): Promise<DhcpReservation[]> {
  const reservations = await readReservations();
  return reservations.filter((r) => r.vmUuid === vmUuid);
}

// DNAT rules written by an older build (or under a different WAN interface)
// don't match the argument vector we generate now, so `-C` never sees them and
// `-D` can never remove them — they'd stay live forever, still hijacking other
// guests' egress. Strip every virtpilot-tagged PREROUTING rule out of the live
// table on startup; applyAllRules re-adds them in the current form from
// port-forwards.json, which is the authoritative list.
async function reconcileNatRules(): Promise<void> {
  for (const chain of ['PREROUTING', 'POSTROUTING']) {
    const dump = await runSafe('iptables', [...WAIT, '-t', 'nat', '-S', chain]);
    for (const line of (dump ?? '').split('\n')) {
      const tokens = tokeniseIptablesRule(line.trim());
      if (tokens[0] !== '-A' || tokens[1] !== chain) continue;
      const commentIdx = tokens.indexOf('--comment');
      if (commentIdx === -1 || !tokens[commentIdx + 1]?.startsWith('virtpilot-')) continue;
      await runSafe('iptables', [...WAIT, '-t', 'nat', '-D', ...tokens.slice(1)]);
    }
  }
}

export async function applyAllRules(): Promise<void> {
  const forwards = await readForwards();
  try {
    await reconcileNatRules();
  } catch (err) {
    console.warn('Failed to reconcile existing port-forward DNAT rules:', err);
  }
  const before = JSON.stringify(forwards);
  for (const fwd of forwards) {
    try {
      await addIptablesRules(fwd);
    } catch (err) {
      console.warn(`Failed to apply iptables rules for port forward ${fwd.id}:`, err);
    }
  }
  // addIptablesRules pins the ingress match it installed onto each record;
  // persist it so a later delete (in another process) can reproduce the exact
  // same vector instead of guessing.
  if (JSON.stringify(forwards) !== before) {
    await writeForwards(forwards).catch((err) => {
      console.warn('Failed to persist resolved port-forward ingress matches:', err);
    });
  }
}
