// /api/vms: everything asked of one VM. The services check and do it, and refuse
// what can't be done in words. Here it is timed, put in the activity log whether
// it worked or not, and answered.

import { Router, type Request, type RequestHandler } from 'express';
import jwt from 'jsonwebtoken';
import path from 'path';
import { config } from '../config.js';
import { badRequest, conflict, failureForLog, failureOf, notFound, sendFailure } from '../lib/httpError.js';
import { HOSTDEV_KEY_RE } from '../lib/hostdevXml.js';
import { validateMac, validateNicModel, validatePositiveInt, validateRate, validateVmName, validateVmUuid } from '../lib/validate.js';
import * as backupService from '../services/backupService.js';
import { deleteCloudInitArtifacts } from '../services/cloudInitService.js';
import * as deviceService from '../services/deviceService.js';
import { chainOf } from '../services/diskChain.js';
import { findVm, isNoSuchVm, needVm, readVmDisks, virsh } from '../services/domain.js';
import * as firewallService from '../services/firewallService.js';
import * as firewallSync from '../services/firewallSync.js';
import * as logService from '../services/logService.js';
import * as networkService from '../services/networkService.js';
import * as portForwardService from '../services/portForwardService.js';
import * as snapshotService from '../services/snapshotService.js';
import * as storageService from '../services/storageService.js';
import { type TraceEntry, formatTrace } from '../services/traceService.js';
import { createVm, type CreateVmRequest } from '../services/vmCreateService.js';
import * as vmDeriveService from '../services/vmDeriveService.js';
import * as vmDiskFiles from '../services/vmDiskFiles.js';
import * as vmDisks from '../services/vmDisks.js';
import { heldBecause, HOLD_EVERYTHING, mustWait, whileHolding } from '../services/vmHold.js';
import * as vmMetaService from '../services/vmMetaService.js';
import * as vmMetricsService from '../services/vmMetricsService.js';
import * as vmService from '../services/vmService.js';
import { generateMac } from '../services/xmlBuilder.js';

export const vmsRouter = Router();

// ─── The shape of a route ────────────────────────────────────────────────────

vmsRouter.param('uuid', (req, res, next, raw) => {
  try {
    req.params.uuid = validateVmUuid(raw);
    next();
  } catch {
    res.status(400).json({ error: 'Invalid VM UUID' });
  }
});

/** A question about a VM: whatever comes back is the answer. */
function tells(look: (uuid: string, req: Request) => object | Promise<object>): RequestHandler {
  return async (req, res) => {
    try {
      res.json(await look(req.params.uuid, req));
    } catch (err: unknown) {
      sendFailure(res, err);
    }
  };
}

interface Done {
  /** For the activity log, under the commands that ran. */
  output?: string;
  /** For whoever asked, beside `ok: true`. */
  answer?: object;
  status?: number;
  /** It was done, but not all of it: the log shows it as a failure. */
  incomplete?: boolean;
}

/** The body of a request, or an empty one: a client may send none at all. */
const fields = (req: Request): Record<string, unknown> => (typeof req.body === 'object' && req.body !== null ? req.body as Record<string, unknown> : {});

/** What a VM is called, for the log: its UUID if nothing knows any better. */
async function nameOf(uuid: string): Promise<string> {
  const meta = await vmMetaService.getVmMeta(uuid).catch(() => null);
  return meta?.name || (await findVm(uuid).catch(() => null))?.name || uuid;
}

/** Something done to a VM. `type` is what the activity log files it under. */
function does(type: logService.LogType | ((req: Request) => logService.LogType), work: (uuid: string, req: Request, trace: TraceEntry[]) => Promise<Done | void>): RequestHandler {
  return async (req, res) => {
    const start = Date.now();
    const { uuid } = req.params;
    const trace: TraceEntry[] = [];
    // Ahead of the work: a VM that has just been deleted has no name to look up.
    const subject = await nameOf(uuid);
    const log = (status: 'success' | 'error', output: string) => void logService.appendLog({
      type: typeof type === 'string' ? type : type(req),
      subject,
      subjectUuid: uuid,
      status,
      output: [formatTrace(trace), output].filter(Boolean).join('\n\n'),
      durationMs: Date.now() - start,
    });
    try {
      const { output = '', answer, status = 200, incomplete } = await work(uuid, req, trace) ?? {};
      log(incomplete ? 'error' : 'success', output);
      res.status(status).json({ ok: true, ...answer });
    } catch (err: unknown) {
      // A request that makes no sense was never an attempt at anything.
      if (failureOf(err).status !== 400) log('error', failureForLog(err));
      sendFailure(res, err);
    }
  };
}

/** For what changes a VM's definition: something long may be about to replace or delete it. */
function assertNotHeld(uuid: string): void {
  if (heldBecause(uuid, 'definition')) throw mustWait(uuid);
}

// ─── All of them ─────────────────────────────────────────────────────────────

vmsRouter.get('/', tells(async () => ({ vms: await vmService.listVmsRaw() })));

vmsRouter.get('/disks', tells(async () => ({ disks: await vmDiskFiles.listDiskFiles() })));

// The disks a VM left when it was deleted without them, or taken away with virsh.
vmsRouter.delete('/disks/:uuid', does('vm.disk.orphan.delete', async (uuid, req) => {
  await vmDiskFiles.deleteLeftDisks(uuid, { forget: req.query.forget === 'true' });
}));

vmsRouter.post('/', async (req, res) => {
  const start = Date.now();
  const body = fields(req) as unknown as CreateVmRequest;
  const log = (entry: { status: 'success' | 'error'; subject: string; subjectUuid?: string; output: string }) =>
    void logService.appendLog({ type: 'vm.create', durationMs: Date.now() - start, ...entry });
  try {
    const { uuid, name, output } = await createVm(body);
    log({ status: 'success', subject: name, subjectUuid: uuid, output });
    res.status(201).json({ uuid, name });
  } catch (err: unknown) {
    if (failureOf(err).status !== 400) log({ status: 'error', subject: String(body.name ?? 'unknown'), output: failureForLog(err) });
    sendFailure(res, err);
  }
});

// ─── One of them ─────────────────────────────────────────────────────────────

vmsRouter.get('/:uuid', async (req, res) => {
  try {
    const [info, nics] = await Promise.all([vmService.getVmInfo(req.params.uuid), vmService.getVmNics(req.params.uuid)]);
    res.json({ vm: { ...info, nics } });
  } catch (err: unknown) {
    // The page says a 404 has been deleted, which libvirt not answering doesn't mean.
    res.status(isNoSuchVm(err) ? 404 : 503).json({ error: failureOf(err).error });
  }
});

vmsRouter.get('/:uuid/meta', tells(async (uuid) => {
  const meta = await vmMetaService.getVmMeta(uuid);
  const ip = await vmService.resolveVmIp(uuid).catch(() => null);
  if (!meta) return { meta: null, ip };
  // The guest's password is only for whoever asks for it, at /credentials. This is polled, cached and logged.
  const { password: _withheld, sealedPassword: _unread, ...rest } = meta;
  return { meta: rest, ip };
}));

vmsRouter.get('/:uuid/credentials', tells(async (uuid) => {
  const meta = await vmMetaService.getVmMeta(uuid);
  if (!meta) throw notFound('Nothing is on record about how to log in to this VM.');
  if (meta.sealedPassword) throw conflict("This password can't be shown: it was stored with another ENCRYPTION_KEY than the one in packages/backend/.env now. The VM still has it, and with the earlier key back in place it can be read again.");
  if (!meta.password) throw notFound('No password is on record for this VM.');
  return { username: meta.username, password: meta.password };
}));

vmsRouter.get('/:uuid/ifaddrs', tells(async (uuid) => ({ ips: await vmService.getVmInterfaceIps(uuid) })));
vmsRouter.get('/:uuid/reservations', tells(async (uuid) => ({ reservations: await portForwardService.getReservationsForVm(uuid) })));
vmsRouter.get('/:uuid/port-forwards', tells(async (uuid) => ({ forwards: await portForwardService.getPortForwardsForVm(uuid) })));

vmsRouter.get('/:uuid/stats', async (req, res) => {
  const stats = await vmService.getVmStats(req.params.uuid).catch(() => null);
  if (!stats) return res.status(503).json({ error: 'VM is not running or stats unavailable' });
  return res.json(stats);
});

vmsRouter.get('/:uuid/metrics', tells((uuid, req) => {
  const asked = String(req.query.range ?? '');
  const range = (['1h', '24h', '7d', '30d'].includes(asked) ? asked : '1h') as vmMetricsService.MetricsRange;
  return { range, history: vmMetricsService.getVmMetricsHistory(uuid, range) };
}));

vmsRouter.post('/:uuid/clone', does('vm.clone', async (uuid, req) => {
  const { name, storageDirId, regenerateCloudInit, password, start } = fields(req);
  if (typeof name !== 'string' || !name.trim()) throw badRequest('name is required.');
  if (storageDirId !== undefined && typeof storageDirId !== 'string') throw badRequest('storageDirId must be a string.');
  if (password !== undefined && typeof password !== 'string') throw badRequest('password must be a string.');
  const clone = await vmDeriveService.cloneVm({
    sourceUuid: uuid,
    newName: validateVmName(name.trim()),
    storageDirId,
    regenerateCloudInit: regenerateCloudInit !== false,
    password,
  });
  if (start === true) {
    await vmService.startVm(clone.uuid).catch((err: unknown) => clone.warnings.push(`The clone was created but did not start: ${failureOf(err).error}`));
  }
  const { uuid: newUuid, name: newName, consistency, warnings } = clone;
  return {
    status: 201,
    output: [`Cloned to "${newName}" (${newUuid}, ${consistency})`, ...warnings, clone.output].filter(Boolean).join('\n'),
    answer: { uuid: newUuid, name: newName, consistency, warnings },
  };
}));

// Everything a VM has is filed under its UUID, so a new name changes three places: libvirt's, the
// record with its login, and the marker in its folder.
vmsRouter.put('/:uuid/rename', does('vm.rename', async (uuid, req) => {
  const newName = validateVmName(fields(req).newName);
  assertNotHeld(uuid);
  const vm = await needVm(uuid);
  if (vm.status !== 'stopped') throw conflict('Shut the VM down first: a running VM can\'t be renamed.');
  if (vm.memorySaved) throw conflict('This VM was stopped with its memory saved ("Save" in virt-manager, or virsh managedsave), and libvirt can\'t rename it until it has gone on from there. Start it and shut it down first.');
  if (newName === vm.name) throw conflict('That is its name already.');
  if (await findVm(newName)) throw conflict(`A VM named "${newName}" already exists.`);
  // One step, on libvirt's side. Undefining and defining it again lost every record of its
  // snapshots, as --snapshots-metadata deletes them and nothing can undefine a VM without it, and
  // for a moment left no VM at all.
  await virsh(['domrename', uuid, newName]);
  await vmMetaService.setVmMetaName(uuid, newName);
  await storageService.writeVmNameMarker(uuid, newName);
  return { output: `Renamed from ${vm.name} to ${newName}`, answer: { newName } };
}));

// `deleteStorage=false` keeps its disks. `forget=true` deletes a VM whose storage can't be reached,
// and with it the record of what is there: for a volume that is never coming back.
vmsRouter.delete('/:uuid', does('vm.delete', (uuid, req, trace) => whileHolding(uuid, 'it is being deleted', HOLD_EVERYTHING, async () => {
  const deleteStorage = req.query.deleteStorage !== 'false';
  const forget = req.query.forget === 'true';
  await needVm(uuid);
  const elsewhere = deleteStorage ? await vmDiskFiles.disksElsewhere(uuid) : [];
  if (deleteStorage) {
    if (!forget) await storageService.assertVmDisksReachable(uuid);
    await vmDiskFiles.assertDisksFree(uuid);
  }

  await vmService.deleteVm(uuid, { keepDisks: !deleteStorage }, trace);
  // It is gone from here on. What was kept for it goes too, each on its own: one that fails must
  // not leave the rest, such as firewall rules on an address the next VM is given.
  const problems: string[] = [];
  const left: string[] = [];
  if (deleteStorage) {
    const inFolders = await storageService.deleteVmDir(uuid, { forget }).then((result) => result.left, (err: unknown) => [failureOf(err).error]);
    const others = await vmDiskFiles.deleteElsewhere(elsewhere, trace);
    const undeleted = [...inFolders, ...others.failed];
    if (undeleted.length > 0) problems.push(`Some of its files could not be deleted. ${undeleted.join(' ')}`);
    left.push(...others.left);
  }
  const cleanUp: Array<readonly [string, () => unknown]> = [
    ['Its cloud-init files', () => deleteCloudInitArtifacts(uuid)],
    ['Its port forwards', () => portForwardService.deletePortForwardsForVm(uuid)],
    ['Its firewall rules', async () => {
      await firewallService.removeVmFirewall(uuid);
      await firewallService.deleteFirewallConfig(uuid);
    }],
    ['Its IP addresses', () => networkService.deallocateVmIps(uuid)],
    ['Its record', () => vmMetaService.deleteVmMeta(uuid)],
    ['Its history', () => vmMetricsService.deleteVmMetrics(uuid)],
    ['Its backup schedule', () => backupService.deleteSchedule(uuid)],
  ];
  for (const [what, remove] of cleanUp) {
    try {
      await remove();
    } catch (err) {
      problems.push(`${what} could not be removed: ${failureOf(err).error}`);
    }
  }
  return {
    output: [...problems, ...left].join('\n\n'),
    incomplete: problems.length > 0,
    answer: problems.length + left.length > 0 ? { warning: `The VM is deleted. ${[...problems, ...left].join(' ')}` } : {},
  };
})));

// ─── Power ───────────────────────────────────────────────────────────────────

/** In the body, or in the address as older clients send it. */
const isForced = (req: Request): boolean => [req.query.force, fields(req).force].some((v) => v === true || v === 'true');

vmsRouter.post('/:uuid/start', does('vm.start', async (uuid) => {
  const output = await vmService.startVm(uuid);
  firewallSync.syncFirewall(uuid);
  return { output };
}));

vmsRouter.post('/:uuid/boot-once', does('vm.boot-once', async (uuid, req) => {
  const { device } = fields(req);
  if (device !== 'cdrom' && device !== 'hd') throw badRequest('device must be cdrom or hd.');
  const output = await vmService.startVmBootOnce(uuid, device);
  firewallSync.syncFirewall(uuid);
  return { output };
}));

vmsRouter.post('/:uuid/stop', does((req) => (isForced(req) ? 'vm.stop.force' : 'vm.stop'), async (uuid, req) => ({
  output: await vmService.stopVm(uuid, isForced(req)),
})));

vmsRouter.post('/:uuid/reboot', does((req) => (isForced(req) ? 'vm.reboot.force' : 'vm.reboot'), async (uuid, req) => ({
  output: isForced(req) ? await vmService.hardRebootVm(uuid) : await vmService.rebootVm(uuid),
})));

vmsRouter.put('/:uuid/autostart', does('vm.autostart.set', async (uuid, req) => {
  const { enabled } = fields(req);
  if (typeof enabled !== 'boolean') throw badRequest('enabled must be true or false.');
  return { output: await vmService.setAutostart(uuid, enabled) };
}));

vmsRouter.put('/:uuid/resources', does('vm.resources.update', async (uuid, req) => {
  const { cpus, memoryMb } = fields(req);
  assertNotHeld(uuid);
  if ((await needVm(uuid)).status !== 'stopped') throw conflict('Shut the VM down first: its CPUs and memory can\'t be changed while it runs.');
  return { output: await vmService.updateVmResources(uuid, cpus, memoryMb) };
}));

// ─── Disks ───────────────────────────────────────────────────────────────────

vmsRouter.post('/:uuid/disks', does('vm.disk.attach', async (uuid, req) => {
  const { target, storageDirId } = fields(req);
  if (target !== undefined && typeof target !== 'string') throw badRequest('target must be a name such as vdb.');
  if (storageDirId !== undefined && typeof storageDirId !== 'string') throw badRequest('storageDirId must be a string.');
  // Never a size of our own choosing: a cleared field arrives as null, and a disk nobody asked
  // for would only hide that.
  const sizeGb = validatePositiveInt(fields(req).sizeGb, 65_536, 'disk size in GB');
  const added = await vmDisks.addDisk(uuid, { sizeGb, target, storageDirId, takenNames: await backupService.diskNamesInBackups(uuid) });
  return { output: added.output, answer: { diskPath: added.diskPath, target: added.target } };
}));

vmsRouter.delete('/:uuid/disks/:target', does('vm.disk.detach', async (uuid, req) => {
  const { output, pending, file } = await vmDisks.detachDisk(uuid, req.params.target);
  return { output, answer: { pending, file } };
}));

vmsRouter.post('/:uuid/disks/:target/resize', does('vm.disk.resize', async (uuid, req) => ({
  output: await vmDisks.resizeDisk(uuid, req.params.target, fields(req).addGb),
})));

// A disk as the file it is, attached or not.

vmsRouter.post('/:uuid/disk-files/:filename/move', does('vm.disk.move', async (uuid, req, trace) => {
  const { filename, from, to } = await vmDiskFiles.moveDiskFile(uuid, req.params.filename, fields(req).storageDirId, trace);
  return {
    output: `${filename}: ${from.name} to ${to.name}`,
    answer: { filename, from: { id: from.id, name: from.name }, to: { id: to.id, name: to.name } },
  };
}));

vmsRouter.post('/:uuid/disk-files/:filename/attach', does('vm.disk.attach', async (uuid, req) => {
  const { output, target } = await vmDisks.attachDiskFile(uuid, req.params.filename);
  return { output, answer: { target } };
}));

vmsRouter.delete('/:uuid/disk-files/:filename', does('vm.disk.delete', async (uuid, req) => {
  await vmDisks.deleteDiskFile(uuid, req.params.filename, { forget: req.query.forget === 'true' });
  return { output: `Deleted ${req.params.filename}` };
}));

// The browser saves the file by going to an address, and an address can't carry the login. So it
// carries this instead: good for one download, and only for a minute. Answered when the disk is
// ready to send, which can take as long as a copy of it.
vmsRouter.post('/:uuid/disk-files/:filename/download-ticket', tells(async (uuid, req) => {
  const id = await vmDiskFiles.prepareDiskDownload(uuid, req.params.filename);
  const exp = Math.floor(Date.now() / 1000) + 60;
  const token = jwt.sign({ scope: 'disk-download', id, vmUuid: uuid, exp }, config.jwtSecret);
  return { url: `/api/downloads/disk?t=${encodeURIComponent(token)}`, expiresAt: new Date(exp * 1000).toISOString() };
}));

// ─── CD drives and what it boots from ────────────────────────────────────────

vmsRouter.post('/:uuid/cdrom', does('vm.cdrom.attach', async (uuid, req) => {
  const { isoFilename, storageDirId, target } = fields(req);
  if (typeof isoFilename !== 'string' || !isoFilename) throw badRequest('isoFilename is required.');
  assertNotHeld(uuid);
  const iso = await storageService.resolveIsoPath(isoFilename, typeof storageDirId === 'string' ? storageDirId : undefined);
  return { output: await vmDisks.insertDisc(uuid, iso, target as string | undefined) };
}));

vmsRouter.delete('/:uuid/cdrom/:target', does('vm.cdrom.detach', async (uuid, req) => {
  assertNotHeld(uuid);
  return { output: await vmDisks.ejectDisc(uuid, req.params.target) };
}));

vmsRouter.get('/:uuid/boot-order', tells(async (uuid) => ({ bootOrder: await vmDisks.getBootOrder(uuid) })));

vmsRouter.put('/:uuid/boot-order', does('vm.boot-order.set', async (uuid, req) => {
  assertNotHeld(uuid);
  return { output: await vmDisks.setBootOrder(uuid, fields(req).bootOrder) };
}));

// ─── NICs ────────────────────────────────────────────────────────────────────

const limitsIn = (body: Record<string, unknown>) => ({
  inboundKbps: validateRate(body.inboundKbps, 'inbound limit'),
  outboundKbps: validateRate(body.outboundKbps, 'outbound limit'),
});

vmsRouter.post('/:uuid/nics', does('vm.nic.attach', async (uuid, req) => {
  const body = fields(req);
  const { networkId } = body;
  if (typeof networkId !== 'string' || !networkId) throw badRequest('networkId is required.');
  const model = validateNicModel(body.model ?? 'virtio');
  const limits = limitsIn(body);
  assertNotHeld(uuid);
  const vm = await needVm(uuid);

  const release = await networkService.holdNetworks([networkId], vm.name);
  try {
    const network = await networkService.getNetwork(networkId);
    if (!network) throw badRequest(`Network ${networkId} not found.`);
    const mac = generateMac();
    let ip: string | undefined;
    if (networkService.usesStaticIps(network)) {
      if (typeof body.staticIp !== 'string' || !body.staticIp) throw badRequest(`An IP address is required on "${network.name}": staticIp is missing.`);
      ip = body.staticIp;
      await networkService.allocateSpecificIp(networkId, uuid, mac, ip);
    }

    let output: string;
    try {
      output = await vmService.attachNic(uuid, network.bridge, model, mac, limits, network.mtu);
    } catch (err) {
      if (ip) await networkService.deallocateByMac(mac).catch(() => {});
      throw err;
    }
    await vmMetaService.changeVmMetaNetworks(uuid, (networks) => [...networks, { networkId, mac, ip, isPrimary: false }]);
    firewallSync.syncFirewall(uuid);
    return { output, answer: { mac } };
  } finally {
    release();
  }
}));

/** With a NIC gone, what was made for it has no row left to remove it from. */
async function forgetNic(uuid: string, mac: string): Promise<void> {
  await portForwardService.deletePortForwardsForNic(uuid, mac);
  await networkService.deallocateByMac(mac);
  await vmMetaService.changeVmMetaNetworks(uuid, (networks) => networks.filter((n) => n.mac.toLowerCase() !== mac));
}

vmsRouter.delete('/:uuid/nics/:mac', does('vm.nic.detach', async (uuid, req) => {
  const mac = validateMac(req.params.mac);
  assertNotHeld(uuid);
  const output = await vmService.detachNic(uuid, mac);
  await forgetNic(uuid, mac);
  // virsh gives up waiting after about 5 seconds, whether or not the guest has let it go.
  // If libvirt can't say, "sent" is still true and "gone" might not be.
  const pending = await vmService.getVmNics(uuid).then((left) => left.some((n) => n.mac.toLowerCase() === mac), () => true);
  // A jump left on its address would filter whichever VM gets that address next. If the guest
  // hasn't let it go yet, the regular check sees to it when it does.
  if (!pending) firewallSync.syncFirewall(uuid);
  return { output, answer: { pending } };
}));

vmsRouter.delete('/:uuid/reservations/:mac', does('vm.nic.unlock-ip', async (uuid, req) => ({
  output: `${await portForwardService.unlockVmIp(uuid, req.params.mac)} is no longer reserved for ${req.params.mac}`,
})));

vmsRouter.put('/:uuid/nics/:mac/bandwidth', does('vm.nic.bandwidth', async (uuid, req) => {
  const limits = limitsIn(fields(req));
  assertNotHeld(uuid);
  return { output: await vmService.setNicBandwidth(uuid, req.params.mac, limits), answer: limits };
}));

// ─── Snapshots ───────────────────────────────────────────────────────────────

vmsRouter.get('/:uuid/snapshots', tells(async (uuid) => ({ snapshots: await snapshotService.listSnapshots(uuid) })));

vmsRouter.post('/:uuid/snapshots', does('vm.snapshot.create', async (uuid, req) => {
  const { name, description } = fields(req);
  const { output, warning } = await snapshotService.createSnapshot(uuid, name, description);
  return { output, answer: { warning } };
}));

vmsRouter.delete('/:uuid/snapshots/:snapshot', does('vm.snapshot.delete', async (uuid, req) => {
  const { output, warning, note } = await snapshotService.deleteSnapshot(uuid, req.params.snapshot, { metadataOnly: req.query.metadataOnly === 'true' });
  return { output: [warning, output].filter(Boolean).join('\n\n'), incomplete: !!warning, answer: { warning, note } };
}));

vmsRouter.post('/:uuid/snapshots/:snapshot/revert', does('vm.snapshot.revert', async (uuid, req) => {
  const before = await vmService.getVmNics(uuid).catch(() => []);
  const { output, warning } = await snapshotService.revertSnapshot(uuid, req.params.snapshot);
  // A NIC added since the snapshot has gone, and a forward for it would point at nothing.
  const after = (await vmService.getVmNics(uuid).catch(() => null))?.map((nic) => nic.mac.toLowerCase());
  if (after) for (const mac of before.map((nic) => nic.mac.toLowerCase())) if (!after.includes(mac)) await forgetNic(uuid, mac);
  firewallSync.syncFirewall(uuid);
  return { output: [warning, output].filter(Boolean).join('\n\n'), answer: { warning } };
}));

/** The template a VM's first disk was made from, which says what its logo is. A guess, and worth no failure. */
async function madeFrom(uuid: string): Promise<string | undefined> {
  const recorded = (await vmMetaService.getVmMeta(uuid).catch(() => null))?.sourceTemplateFilename;
  if (recorded) return recorded;
  const first = (await readVmDisks(uuid).catch(() => [])).find((disk) => disk.target === 'vda');
  const bottom = first && (await chainOf(first).catch(() => [])).slice(1).pop();
  return bottom && /\.(?:qcow2|img)$/.test(bottom) ? path.basename(bottom) : undefined;
}

vmsRouter.post('/:uuid/snapshots/:snapshot/to-template', does('vm.snapshot.export', async (uuid, req) => {
  const { templateName, storageDirId, overwrite } = fields(req);
  const displayName = typeof templateName === 'string' ? templateName.trim() : '';
  // "Ubuntu 24.04" is what it is called, and Ubuntu-24-04.qcow2 the file.
  const plain = displayName.replace(/[^a-zA-Z0-9_-]/g, '-').replace(/^[^a-zA-Z0-9]+/, '').slice(0, 200);
  if (!plain) throw badRequest('A template needs a name with a letter or number in it.');
  const filename = `${plain}.qcow2`;
  const { output } = await snapshotService.exportSnapshotAsTemplate(uuid, req.params.snapshot, { filename, displayName, storageDirId, overwrite: overwrite === true });
  return { output, answer: { filename, sourceTemplateFilename: await madeFrom(uuid) } };
}));

// ─── Firewall ────────────────────────────────────────────────────────────────

vmsRouter.get('/:uuid/firewall', tells(async (uuid) => {
  const cfg = await firewallService.getFirewallConfig(uuid);
  // What is saved isn't always in force: nothing puts rules back after the host restarts.
  return { ...cfg, ...(await firewallService.getFirewallStatus(uuid, cfg)) };
}));

vmsRouter.put('/:uuid/firewall', tells(async (uuid, req) => {
  const body = fields(req) as unknown as firewallService.FirewallConfig;
  if (!Array.isArray(body.rules)) throw badRequest('rules must be a list.');
  // Refused now if it could never be applied, rather than when somebody tries to.
  await firewallService.saveFirewallConfig(uuid, {
    rules: body.rules,
    defaultInbound: body.defaultInbound ?? 'allow',
    defaultOutbound: body.defaultOutbound ?? 'allow',
    allowEstablishedInbound: body.allowEstablishedInbound ?? false,
    allowEstablishedOutbound: body.allowEstablishedOutbound ?? false,
  });
  return { ok: true };
}));

vmsRouter.post('/:uuid/firewall/apply', does('vm.firewall.apply', async (uuid) => {
  // Every routed NIC's address that can be known, and every NIC's tap. There needn't be any: a VM
  // that is off, or still waiting for an address, gets its rules from the moment it has one.
  const { addresses, ports } = await firewallSync.firewallPlan(uuid);
  // Every forward's address too: its ACCEPT is below the firewall's jumps only on an address they name.
  const ips = [...new Set([...addresses, ...(await portForwardService.getPortForwardsForVm(uuid)).map((f) => f.vmIp)])];
  const cfg = await firewallService.getFirewallConfig(uuid);
  const { bridgeError } = await firewallService.applyFirewallRules(uuid, ips, cfg, ports);
  const where = [...ips, ...ports];
  const warning = bridgeError ? `Applied to traffic routed through this host, but not across the bridge: ${bridgeError}`
    : where.length > 0 ? undefined
      : 'Applied. This VM is off or has no NIC, so nothing is being filtered until it starts, and the rules then go on by themselves.';
  return {
    output: `Applied ${cfg.rules.length} rule(s) to ${where.join(', ') || 'no NIC yet'}${bridgeError ? `. Not across the bridge: ${bridgeError}` : ''}`,
    incomplete: !!bridgeError,
    answer: { warning },
  };
}));

// ─── Device passthrough ──────────────────────────────────────────────────────

// Read from the VM's own definition, so a device that has since left the host is still listed (and
// can be detached), and a change waiting for the next start or stop says so.
vmsRouter.get('/:uuid/devices', tells((uuid) => deviceService.getVmDevices(uuid)));

vmsRouter.post('/:uuid/devices', does('vm.device.attach', async (uuid, req, trace) => {
  const { deviceId } = fields(req);
  if (typeof deviceId !== 'string' || !/^(?:pci_[0-9a-f]{4}_[0-9a-f]{2}_[0-9a-f]{2}_[0-7]|usb_\d{1,3}-\d{1,3}(?:\.\d{1,3}){0,6})$/.test(deviceId)) {
    throw badRequest('deviceId is required.');
  }
  assertNotHeld(uuid);
  const result = await deviceService.attachDevice(uuid, deviceId, trace);
  return { output: result.reason, answer: result };
}));

function deviceKey(req: Request): string {
  if (!HOSTDEV_KEY_RE.test(req.params.key)) throw badRequest('That is not a device.');
  return req.params.key;
}

// Undoes a detach that is waiting for the VM to stop.
vmsRouter.post('/:uuid/devices/:key/keep', does('vm.device.keep', async (uuid, req, trace) => {
  const key = deviceKey(req);
  assertNotHeld(uuid);
  return { answer: await deviceService.keepAttached(uuid, key, trace) };
}));

vmsRouter.delete('/:uuid/devices/:key', does('vm.device.detach', async (uuid, req, trace) => {
  const key = deviceKey(req);
  assertNotHeld(uuid);
  const result = await deviceService.detachDevice(uuid, key, trace);
  return { output: result.reason, answer: result };
}));
