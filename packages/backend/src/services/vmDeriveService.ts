// Builds a brand-new VM out of an existing one.
//
// Two callers, one mechanism:
//   • cloneVm            — copies a live (or stopped) VM's disks
//   • createVmFromBackup — materialises a backup's disks, flattening any
//                          incremental chain on the way out
//
// Both end up doing the same thing: take a domain XML that describes a working
// machine, re-key everything that must be unique on a host (UUID, name, MAC
// addresses, NVRAM path, disk paths), regenerate cloud-init so the guest comes
// up with its own identity, and hand the result to `virsh define`.

import fs from 'fs/promises';
import path from 'path';
import { randomUUID } from 'crypto';
import { config } from '../config.js';
import { otherTargets, parseDomainDisks } from '../lib/domainDisks.js';
import { withNoBootAddress, withNvramAt, withoutClaims, withoutDiscs } from '../lib/domainEdits.js';
import { parseHostdevs, stripBackingStores, stripHostdevs } from '../lib/hostdevXml.js';
import { conflict, failureOf, HttpError } from '../lib/httpError.js';
import { asksByMachineId } from '../lib/natNetwork.js';
import { listed } from '../lib/templateUse.js';
import { validateVmName, validateVmUuid, validateMac, escapeXml } from '../lib/validate.js';
import * as backupService from './backupService.js';
import { buildCloudInitIso, buildNetworkSeed, isSeed, LONGEST_PASSWORD, nicCloudInitFor, validateGuestPassword, type NicCloudInit } from './cloudInitService.js';
import { openDisks } from './diskChain.js';
import { copyVmDisks } from './diskCopyService.js';
import { findVm, getVmXml, isLive, needVm, readDefinitions, savedDefinitions, virsh } from './domain.js';
import { hostKey } from './hostKey.js';
import { settleLayers } from './imageLayers.js';
import * as networkService from './networkService.js';
import { copyNvram, nvramOf } from './nvram.js';
import * as storageService from './storageService.js';
import { type TraceEntry, formatTrace } from './traceService.js';
import { undoPartialVm } from './vmCreateService.js';
import { copyNames, missingDiscs, planCopy } from './vmDisks.js';
import { HOLD_DISKS, HOLD_FROM_CHANGE, whileHolding } from './vmHold.js';
import * as vmMetaService from './vmMetaService.js';
import { nicSourceExists, parseInterfacesFromXml } from './vmService.js';
import { buildDriveXml, generateMac } from './xmlBuilder.js';

// ─── Domain XML derivation ────────────────────────────────────────────────────

export interface DerivedNic {
  oldMac: string;
  newMac: string;
}

export interface DeriveDomainXmlOptions {
  sourceXml: string;
  newUuid: string;
  newName: string;
  /** libvirt disk target (`vda`) -> absolute path of the new VM's image, always a qcow2. A disk with none is left out. */
  diskPathByTarget: Map<string, string>;
  nicMacs: DerivedNic[];
  /** Whether another VM here has something that only one can: see `withoutClaims`. */
  taken?: (claim: string) => boolean;
  /** Where the new VM's UEFI variables live. Omit for a BIOS domain. */
  nvramPath?: string;
  /** The new VM's own seed. Null for one that has none, whose source had none VirtPilot made. */
  cloudInitIsoPath: string | null;
}

// Matches a <source .../> element in either self-closing or container form.
// libvirt emits the latter when the source carries a <seclabel> child.
const SOURCE_ELEMENT = /<source\b[^>]*(?:\/>|>[\s\S]*?<\/source>)/;

/**
 * A name for one more drive. libvirt puts a drive where its name says (`sdc`: third on the first controller),
 * and refuses it if something is there, as it can be with an address that was written by hand.
 */
function nameForDrive(xml: string, bus: 'sata' | 'scsi'): string {
  const names = [...parseDomainDisks(xml).map((disk) => disk.target), ...otherTargets(xml)];
  const places = [...xml.matchAll(/<address\b[^>]*\btype=['"]drive['"][^>]*>/g)]
    .map(([tag]) => ['controller', 'unit'].map((part) => tag.match(new RegExp(`\\b${part}=['"](\\d+)`))?.[1]).join(':'));
  const onEach = bus === 'sata' ? 6 : 7;
  return [...'abcdefghijklmnopqrstuvwxyz'].map((letter) => `sd${letter}`)
    .find((name, i) => !names.includes(name) && !places.includes(`${Math.floor(i / onEach)}:${i % onEach}`))!;
}

/**
 * Rewrites a domain XML so it describes a *different* machine.
 *
 * Everything a host enforces uniqueness on has to change, or the define will be
 * rejected (name, UUID) or the two VMs will fight at runtime (MAC addresses,
 * NVRAM, VNC port and the rest: see `withoutClaims`).
 */
export function deriveDomainXml(opts: DeriveDomainXmlOptions): string {
  let xml = opts.sourceXml;

  // The cached backing chain describes the *source's* images. The new VM's
  // disks are standalone copies, so carrying it over hands libvirt a chain the
  // file does not have — the same stale-cache condition that makes qemu refuse
  // to open a disk with `Failed to get "write" lock`. Drop it and let libvirt
  // re-probe from the images.
  xml = stripBackingStores(xml);
  // Security labels and device aliases belong to the domain that generated
  // them. libvirt rejects a user-supplied alias that isn't `ua-`-prefixed, and
  // regenerates both for a new domain anyway.
  xml = xml.replace(/[ \t]*<seclabel\b[^>]*(?:\/>|>[\s\S]*?<\/seclabel>)\n?/g, '');
  xml = xml.replace(/[ \t]*<alias\s+name=['"][^'"]*['"]\s*\/>\n?/g, '');
  xml = withoutClaims(xml, opts.newUuid, opts.taken).xml;
  // Passed-through devices are one machine's hardware. A copy that kept them
  // would claim the original's GPU or USB key, and whichever VM started second
  // would fail (or, for USB, quietly take it).
  xml = stripHostdevs(xml).xml;

  xml = xml.replace(/<name>[^<]*<\/name>/, () => `<name>${escapeXml(opts.newName)}</name>`);
  xml = xml.replace(/<uuid>[^<]*<\/uuid>/, () => `<uuid>${escapeXml(opts.newUuid)}</uuid>`);

  if (opts.nvramPath) xml = withNvramAt(xml, opts.nvramPath);

  xml = xml.replace(/<mac\s+address=['"]([^'"]+)['"]\s*\/>/g, (whole, mac: string) => {
    const mapped = opts.nicMacs.find((n) => n.oldMac.toLowerCase() === mac.toLowerCase());
    return mapped ? `<mac address="${escapeXml(mapped.newMac)}"/>` : whole;
  });

  // The copy's seed goes where the source's was, as a guest like it has found it there, and otherwise into the
  // first empty drive: the source's was ejected, or the source is a copy from before 2.18.4 that was to stay what
  // its own was. `buildDomainXml` says why on two buses. A VM from before has no virtio-scsi, and came up without.
  const seed = opts.cloudInitIsoPath && `<source file="${escapeXml(opts.cloudInitIsoPath)}"/>`;
  const seedOn = parseDomainDisks(xml).filter((disk) => disk.device === 'cdrom' && isSeed(disk.source)).map((drive) => drive.bus);
  const without = new Set<string>();
  if (seed && !seedOn.some((bus) => bus !== 'scsi')) without.add('sata');
  if (seed && !seedOn.includes('scsi') && /<controller\b[^>]*\bmodel=['"]virtio-scsi['"]/.test(xml)) without.add('scsi');
  xml = xml.replace(/[ \t]*<disk\b[^>]*>[\s\S]*?<\/disk>\n?/g, (block) => {
    const target = block.match(/<target\s+dev=['"]([^'"]+)['"]/)?.[1];
    const [drive] = parseDomainDisks(block);

    if (drive?.device === 'cdrom') {
      if (isSeed(drive.source)) {
        // Pointing the new VM at the source's would leave it depending on a file that goes with the source VM.
        if (seed) return block.replace(SOURCE_ELEMENT, () => seed);
        // The drive on virtio-scsi is there for a seed alone.
        return drive.bus === 'scsi' ? '' : withoutDiscs(block, [drive.source]);
      }
      // Any other disc is a shared, read-only ISO in a storage directory, which both VMs can have, so it stays.
      if (drive.source || !without.delete(drive.bus)) return block;
      return block.replace(/([ \t]*)<target\b/, (tag, indent: string) => `${indent}${seed}\n${tag}`);
    }

    // One that wasn't copied is the source's own. Both VMs writing to it would ruin it.
    const newPath = target && opts.diskPathByTarget.get(target);
    if (!newPath) return '';
    return block
      .replace(SOURCE_ELEMENT, () => `<source file="${escapeXml(newPath)}"/>`)
      .replace(/(<driver\b[^>]*\btype=)(['"])[^'"]*\2/, '$1$2qcow2$2');
  });

  // With a disc in every drive there is.
  for (const bus of ['sata', 'scsi'] as const) {
    if (!without.has(bus)) continue;
    const drive = buildDriveXml({ target: nameForDrive(xml, bus), bus, file: opts.cloudInitIsoPath! });
    xml = xml.replace(/[ \t]*<\/devices>/, (end) => `${drive}\n${end}`);
  }

  return seed ? withNoBootAddress(xml) : xml;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * VM names accept characters hostnames do not (`_`, leading digits are fine but
 * leading/trailing dots and hyphens are not). Coerce rather than reject, so
 * cloning `web_01` doesn't fail on a technicality.
 */
export function toHostname(name: string): string {
  const labels = name
    .split('.')
    .map((l) => l.replace(/[^A-Za-z0-9-]/g, '-').replace(/^-+/, '').replace(/-+$/, '').slice(0, 63))
    .filter(Boolean);
  return labels.length > 0 ? labels.join('.') : 'vm';
}

function usesUefi(xml: string): boolean {
  return /<nvram\b/.test(xml);
}

interface DerivedNetworking {
  nicMacs: DerivedNic[];
  cloudInitNics: NicCloudInit[];
  metaNetworks: vmMetaService.VmNetworkAlloc[];
  warnings: string[];
  /** On one of its networks the DHCP server isn't known to go by NICs, and may take the copy for its source. */
  mistakable: boolean;
}

/**
 * Gives every NIC a fresh MAC, and a fresh IP where the source held a static
 * allocation — two machines sharing either would take each other off the
 * network.
 */
async function deriveNetworking(
  sourceNics: Array<{ mac: string; source: string }>,
  sourceMeta: vmMetaService.VmMeta | null,
  newUuid: string,
): Promise<DerivedNetworking> {
  const nicMacs: DerivedNic[] = [];
  const cloudInitNics: NicCloudInit[] = [];
  const metaNetworks: vmMetaService.VmNetworkAlloc[] = [];
  const warnings: string[] = [];
  let mistakable = false;

  for (const [index, nic] of sourceNics.entries()) {
    const oldMac = validateMac(nic.mac);
    const newMac = generateMac();
    nicMacs.push({ oldMac, newMac });

    const alloc = sourceMeta?.networks?.find((n) => n.mac.toLowerCase() === oldMac.toLowerCase());
    const isPrimary = alloc?.isPrimary ?? index === 0;
    const network = alloc?.networkId ? await networkService.getNetwork(alloc.networkId) : null;

    const needsStatic = !!network && networkService.usesStaticIps(network);

    if (needsStatic && alloc) {
      const status = await networkService.getNetworkIpStatus(alloc.networkId);
      // The list can't know of a guest with no agent that set its own address. Taking one asks
      // who answers for it, and the next free one is as good. So many refused in a row is
      // something else, such as a device answering for the whole network, which it says.
      let free: string | undefined;
      let refused = '';
      for (const { ip } of status.filter((s) => !s.allocated && s.ip !== network!.gateway).slice(0, 16)) {
        try {
          await networkService.allocateSpecificIp(alloc.networkId, newUuid, newMac, ip);
          free = ip;
          break;
        } catch (err) {
          if (!(err instanceof networkService.NetworkError && err.status === 409)) throw err;
          refused = err.message;
        }
      }
      if (!free) {
        throw conflict(
          `Network "${network!.name}" has no free IP addresses left - free one before creating another VM on it${refused ? `. The last one tried: ${refused}` : ''}`,
        );
      }
      cloudInitNics.push(nicCloudInitFor(network!, newMac, isPrimary, free));
      metaNetworks.push({ networkId: alloc.networkId, mac: newMac, ip: free, isPrimary });
      if (alloc.ip && alloc.ip !== free) {
        warnings.push(sourceMeta?.username
          ? `NIC ${index + 1} was given ${free} (the source VM keeps ${alloc.ip}).`
          // Its system was installed by hand, so there is no telling it.
          : `${free} is set aside for NIC ${index + 1}, but the guest still has ${alloc.ip}, which is the source's. Change it in the guest before the two run side by side.`);
      }
    } else {
      cloudInitNics.push(network ? nicCloudInitFor(network, newMac, isPrimary) : { mac: newMac, isPrimary, ipConfig: { mode: 'dhcp' } });
      if (alloc?.networkId) metaNetworks.push({ networkId: alloc.networkId, mac: newMac, isPrimary });
      mistakable ||= nic.source !== '-' && !(await networkService.tellsCopiesApart(nic.source));
    }
  }

  // cloud-init's default route comes off the primary NIC; without exactly one,
  // the guest can come up with no gateway at all.
  if (cloudInitNics.length > 0 && !cloudInitNics.some((n) => n.isPrimary)) {
    cloudInitNics[0].isPrimary = true;
    if (metaNetworks[0]) metaNetworks[0].isPrimary = true;
  }

  return { nicMacs, cloudInitNics, metaNetworks, warnings, mistakable };
}

// ─── Core provisioning ────────────────────────────────────────────────────────

export interface DiskPlacement {
  target: string;
  filename: string;
  destPath: string;
}

interface ProvisionOptions {
  sourceXml: string;
  /** Disks to give the new VM, keyed by the source's libvirt target. */
  disks: Array<{ target: string; filename: string }>;
  /** Writes the images. Called once with every resolved destination path. */
  copyDisks: (placements: DiskPlacement[], trace: TraceEntry[]) => Promise<void>;
  /** The source's UEFI variables, if there are any. */
  nvram: string | null;
  sourceMeta: vmMetaService.VmMeta | null;
  newName: string;
  storageDirId?: string;
  /** Have the guest take on a new name, and `passwordOverride` if there is one. Otherwise it only learns of its new network cards. */
  regenerateCloudInit: boolean;
  passwordOverride?: string;
  sourceTemplateFilename?: string;
}

export interface ProvisionResult {
  uuid: string;
  name: string;
  output: string;
  warnings: string[];
}

async function provisionDerivedVm(opts: ProvisionOptions): Promise<ProvisionResult> {
  const newName = validateVmName(opts.newName);

  // libvirt enforces name uniqueness; catch it here rather than half-way
  // through, once disks have already been written.
  if (await findVm(newName)) throw conflict(`A VM named "${newName}" already exists`);

  if (opts.disks.length === 0) throw new HttpError(422, 'The source has no disks to copy');
  if (opts.passwordOverride) validateGuestPassword(opts.passwordOverride);

  const uuid = randomUUID();
  const trace: TraceEntry[] = [];
  const warnings: string[] = [];

  // Until libvirt has heard of it, nothing else keeps its networks here, and a copy can take hours.
  const sourceNics = parseInterfacesFromXml(opts.sourceXml);
  const releaseNetworks = await networkService.holdNetworks(sourceNics.map((n) => n.source), newName);

  try {
    // After the hold, or a delete under way would be missed. Restoring a VM whose network has gone
    // is still worth having: its NIC can be replaced once it is here.
    for (const [index, nic] of sourceNics.entries()) {
      if (nic.source !== '-' && !(await nicSourceExists(nic.source))) {
        warnings.push(`NIC ${index + 1} is on ${nic.source}, which is no longer on this host. The VM won't start until that NIC is removed.`);
      }
    }

    // A disc whose storage is away is as good as gone: this is how a VM comes back when that storage doesn't.
    const drives = parseDomainDisks(opts.sourceXml).filter((disk) => !isSeed(disk.source));
    const discs = (await Promise.all(drives.map((drive) => missingDiscs([drive]).catch(() => [drive.source])))).flat();
    if (discs.length > 0) warnings.push(`The CD drive is empty, as its disc can't be found: ${discs.map((disc) => path.basename(disc)).join(', ')}.`);

    // ── Networking ──────────────────────────────────────────────────────────
    // Ahead of the disks: a pool with nothing to give should say so before an hours-long copy.
    // From the XML being rewritten, not a list read separately: every MAC it holds has to change,
    // and a list that came back empty would leave two VMs with the same one, without a word.
    const net = await deriveNetworking(sourceNics, opts.sourceMeta, uuid);
    warnings.push(...net.warnings);

    await storageService.ensureSystemDirs();
    await storageService.ensureSystemVmDir(uuid);

    // ── Disks ───────────────────────────────────────────────────────────────
    const placements: DiskPlacement[] = [];
    for (const disk of opts.disks) {
      const destPath = await storageService.prepareVmDiskPath(uuid, disk.filename, opts.storageDirId);
      placements.push({ target: disk.target, filename: disk.filename, destPath });
    }
    await opts.copyDisks(placements, trace);

    // Its state belongs to the source, and libvirt keeps that to itself.
    if (/<tpm\b/.test(opts.sourceXml)) warnings.push('The new VM has a TPM of its own with nothing in it, so a guest that keeps its disk key there, as BitLocker does, asks for its recovery key.');

    const passedThrough = parseHostdevs(opts.sourceXml).length;
    if (passedThrough > 0) {
      warnings.push(`The source's ${passedThrough === 1 ? 'passed-through device stays' : `${passedThrough} passed-through devices stay`} with it: the new VM has none. Attach others on its Devices tab.`);
    }

    // A source that has gone, as with a VM that is restored after it was deleted, has left what it had to the new one.
    const claims = new Set((await savedDefinitions()).flatMap((xml) => withoutClaims(xml, uuid).claims));
    const taken = (claim: string) => claims.has(claim);
    const { taps, ports } = withoutClaims(opts.sourceXml, uuid, taken);
    if (taps.length > 0) warnings.push(`The new VM has no tap device named ${listed(taps)}, as only one VM can have that. Firewall rules on this host that go by the name don't count for it.`);
    if (ports.length > 0) warnings.push(`The new VM has a plain serial port in place of ${listed(ports)}, which only one VM can use.`);

    // ── cloud-init ──────────────────────────────────────────────────────────
    // The seed's instance-id is the VM UUID, so a new UUID makes cloud-init
    // treat the guest as a new instance and re-apply hostname, network config
    // and credentials on first boot. That is what stops a clone coming up as a
    // second copy of the original.
    let cloudInitIsoPath: string | null = null;
    const meta = opts.sourceMeta;
    const canRegenerate = opts.regenerateCloudInit && !!meta?.username;
    // Only what the guest is given goes on record.
    const password = (canRegenerate && opts.passwordOverride) || meta?.password || '';
    const unread = password ? undefined : meta?.sealedPassword;
    if (opts.passwordOverride && !opts.regenerateCloudInit) warnings.push('The guest keeps the password it has: a new one goes with an identity of its own.');
    if (unread) warnings.push("The guest keeps the password it has, which can't be shown here: it was stored with another ENCRYPTION_KEY than the one in packages/backend/.env now.");
    if (opts.regenerateCloudInit && !meta?.username) {
      warnings.push('The source has no cloud-init credentials recorded, so no new seed was generated - the guest keeps its original hostname and login.');
    }
    if (net.mistakable && asksByMachineId(meta)) {
      warnings.push('The copy of a Linux guest has the machine ID of its source. Some DHCP servers go by that, and give both VMs one address. To run them side by side, give the copy an ID of its own in its console: sudo rm -f /etc/machine-id /var/lib/dbus/machine-id && sudo systemd-machine-id-setup, then restart it.');
    }
    if (canRegenerate) {
      const ours = (await hostKey())?.publicKey;
      const sshKeys = ours ? [ours] : [];
      cloudInitIsoPath = await buildCloudInitIso(
        uuid,
        {
          hostname: toHostname(newName),
          username: meta!.username,
          // One that came with the source can be longer than any that is taken now. It is on the disk.
          password: Buffer.byteLength(password) > LONGEST_PASSWORD ? '' : password,
          sshKeys,
          nics: net.cloudInitNics,
          copied: true,
        },
        trace,
      );
    } else if (meta?.username) {
      cloudInitIsoPath = await buildNetworkSeed(uuid, net.cloudInitNics, trace);
    }

    // ── Domain XML ──────────────────────────────────────────────────────────
    const nvramPath = usesUefi(opts.sourceXml)
      ? path.join(storageService.getSystemVmDir(uuid), `${uuid}-nvram.fd`)
      : undefined;

    if (nvramPath) {
      await copyNvram(opts.nvram, nvramPath, trace).catch((err: unknown) => {
        warnings.push(`The source's UEFI variables could not be copied, so the new VM may not find its boot loader. ${failureOf(err).error}`);
      });
    }

    const domainXml = deriveDomainXml({
      sourceXml: withoutDiscs(opts.sourceXml, discs),
      newUuid: uuid,
      newName,
      diskPathByTarget: new Map(placements.map((p) => [p.target, p.destPath])),
      nicMacs: net.nicMacs,
      taken,
      nvramPath,
      cloudInitIsoPath,
    });

    const xmlPath = path.join(config.cloudInitDir, `${uuid}-domain.xml`);
    await fs.writeFile(xmlPath, domainXml, 'utf8');
    await virsh(['define', xmlPath], trace);

    await storageService.writeVmNameMarker(uuid, newName);
    await vmMetaService.saveVmMeta({
      uuid,
      name: newName,
      username: meta?.username ?? '',
      password,
      ...(unread && { sealedPassword: unread }),
      networks: net.metaNetworks,
      createdAt: new Date().toISOString(),
      ...(opts.sourceTemplateFilename ? { sourceTemplateFilename: opts.sourceTemplateFilename } : {}),
    });

    return { uuid, name: newName, output: formatTrace(trace), warnings };
  } catch (err) {
    // Roll back everything this call created. Without it a failure half-way
    // leaves multi-GB disks and an IP allocation attached to a VM that libvirt
    // never learned about.
    await undoPartialVm(uuid);
    throw err;
  } finally {
    releaseNetworks();
  }
}

// ─── Clone ────────────────────────────────────────────────────────────────────

export interface CloneVmOptions {
  sourceUuid: string;
  newName: string;
  storageDirId?: string;
  /** Give the clone its own hostname, credentials and IP. On by default. */
  regenerateCloudInit?: boolean;
  /** Set a different guest password on the clone. */
  password?: string;
}

export async function cloneVm(opts: CloneVmOptions): Promise<ProvisionResult & { consistency: string }> {
  const sourceUuid = validateVmUuid(opts.sourceUuid);
  const { status } = await needVm(sourceUuid);
  return whileHolding(sourceUuid, 'it is being cloned', isLive(status) ? HOLD_FROM_CHANGE : HOLD_DISKS, async () => {
    const before: TraceEntry[] = [];
    await settleLayers(sourceUuid, before);
    const definitions = await readDefinitions(sourceUuid);
    const { live } = definitions;
    await openDisks(definitions.saved, before);
    const { images, rest, notes: without, none } = planCopy(definitions, 'the clone');
    if (images.length === 0) throw conflict(none);
    const names = await copyNames(sourceUuid, images);
    const sourceXml = await getVmXml(sourceUuid);
    const sourceMeta = await vmMetaService.getVmMeta(sourceUuid);

    let consistency = 'offline';
    let notes: string[] = [];
    const made = await provisionDerivedVm({
      sourceXml,
      disks: images.map(({ target }, i) => ({ target, filename: names[i] })),
      copyDisks: async (placements, trace) => {
        const copy = await copyVmDisks({
          vmUuid: sourceUuid,
          live,
          disks: placements.map(({ destPath }, i) => ({ target: images[i].target, sourcePath: images[i].source, format: images[i].format, destPath })),
          excludeTargets: rest,
          // No checkpoint: that is for backups, and would stay behind on the source.
          label: `vpclone-${Date.now().toString(36)}`,
          trace,
        });
        notes = copy.notes;
        if (live || !copy.consistent) consistency = copy.consistent ? 'app-consistent' : 'crash-consistent';
      },
      nvram: nvramOf(sourceXml),
      sourceMeta,
      newName: opts.newName,
      storageDirId: opts.storageDirId,
      regenerateCloudInit: opts.regenerateCloudInit ?? true,
      passwordOverride: opts.password,
      sourceTemplateFilename: sourceMeta?.sourceTemplateFilename,
    });
    return { ...made, warnings: [...without, ...made.warnings], output: [formatTrace(before), ...notes, made.output].filter(Boolean).join('\n'), consistency };
  });
}

// ─── Restore into a new VM ────────────────────────────────────────────────────

export interface RestoreAsNewVmOptions {
  sourceVmUuid: string;
  backupId: string;
  newName: string;
  storageDirId?: string;
  regenerateCloudInit?: boolean;
  password?: string;
}

/**
 * Rebuilds a complete VM from a backup rather than overwriting an existing
 * one's disks — the path that turns backups into "recover the machine I
 * deleted" instead of only "roll this machine back".
 */
export async function createVmFromBackup(opts: RestoreAsNewVmOptions): Promise<ProvisionResult & { sourceVmName: string }> {
  const sourceVmUuid = validateVmUuid(opts.sourceVmUuid);
  return backupService.whileReadingBackups(sourceVmUuid, async () => {
    const { manifest, bdir } = await backupService.openBackupForRestore(sourceVmUuid, opts.backupId);
    if (!manifest.libvirtXml) {
      throw new HttpError(422, 'This backup predates full-VM restore - its manifest has no domain definition to rebuild from');
    }
    if (manifest.disks.length === 0) throw new HttpError(422, 'Backup contains no disks');

    const nvram = backupService.nvramIn(manifest, bdir);
    const has = new Set(manifest.disks.map((disk) => disk.target));
    const without = [...parseDomainDisks(manifest.libvirtXml).filter((disk) => disk.device === 'disk').map((disk) => disk.target), ...otherTargets(manifest.libvirtXml)].filter((target) => !has.has(target));
    const sourceMeta = backupService.decodeMetaFromManifest(manifest.vmMeta);
    const made = await provisionDerivedVm({
      sourceXml: manifest.libvirtXml,
      disks: manifest.disks.map((d) => ({ target: d.target, filename: backupService.assertSafeBackupDiskFilename(d.filename) })),
      copyDisks: async (placements, trace) => {
        // Flattens the incremental chain — the new VM gets one standalone image.
        await backupService.materialiseBackupDisks(placements.map(({ filename, destPath }) => ({ src: path.join(bdir, filename), dest: destPath })), trace);
      },
      nvram,
      sourceMeta,
      newName: opts.newName,
      storageDirId: opts.storageDirId,
      regenerateCloudInit: opts.regenerateCloudInit ?? true,
      passwordOverride: opts.password,
      sourceTemplateFilename: sourceMeta?.sourceTemplateFilename,
    });
    return {
      ...made,
      sourceVmName: manifest.vmName,
      warnings: [
        ...(without.length > 0 ? [`The new VM goes without ${without.join(', ')}, which ${without.length === 1 ? 'is' : 'are'} not in the backup.`] : []),
        ...(!nvram && usesUefi(manifest.libvirtXml) ? ["This backup has no copy of the VM's UEFI boot entries, as those made before 2.18.0 don't. If the guest doesn't start by itself, pick its boot loader in the firmware's Boot Manager."] : []),
        ...made.warnings,
      ],
    };
  });
}
