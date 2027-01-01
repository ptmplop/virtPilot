import { Router, type Request } from 'express';
import { logged } from '../middleware/logged.js';
import { findVm } from '../services/domain.js';
import * as networkService from '../services/networkService.js';
import type { Network } from '../services/networkService.js';
import * as portForwardService from '../services/portForwardService.js';
import type { PortForward } from '../services/portForwardService.js';
import * as vmService from '../services/vmService.js';
import { listVmMetas } from '../services/vmMetaService.js';
import { isManagedBridge, readBridgeRuntime } from '../services/bridgeService.js';
import { readVxlanRuntime, type VxlanRuntime } from '../services/vxlanService.js';
import { parseDhcpLeases } from '../lib/vmAddresses.js';
import { VXLAN_DEFAULT_PORT } from '../lib/vxlan.js';
import { validateIpv4, ValidationError } from '../lib/validate.js';
import { virsh } from '../services/safeExec.js';
import { failureOf, sendFailure } from '../lib/httpError.js';

export const networksRouter = Router();

// ─── VXLAN ────────────────────────────────────────────────────────────────────
// Above the /:id routes: "vxlan" is not a network ID.

// What the form needs: the ID "next available" would give, and every ID it can't
// have, including ones in use outside VirtPilot.
networksRouter.get('/vxlan/ids', async (_req, res) => {
  try {
    res.json(await networkService.listVxlanIds());
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

interface VxlanVm {
  id: string;
  name: string;
  status: string;
  mac: string;
  ip?: string;
  onlyIn?: 'live' | 'saved';
}

// The live state of every VXLAN, read from the host and libvirt on each call: what
// its tunnel is doing and which VMs are connected, running or not.
networksRouter.get('/vxlan/status', async (_req, res) => {
  try {
    const networks = (await networkService.listNetworks()).filter((n) => n.type === 'vxlan');
    const status: Record<string, VxlanRuntime & { vms: VxlanVm[] }> = {};
    if (networks.length > 0) {
      const [runtime, vms, metas] = await Promise.all([readVxlanRuntime(networks), vmService.listVmsWithNics(networks), listVmMetas()]);
      const staticIp = new Map(metas.flatMap((m) => (m.networks ?? []).map((a) => [a.mac.toLowerCase(), a.ip] as const)));
      for (const n of networks) {
        const onThis = vms.flatMap((vm) => vm.nics.filter((nic) => nic.source === n.bridge).map((nic) => ({ vm, nic })));
        const leases = n.ipMode === 'dhcp' && onThis.length > 0
          ? parseDhcpLeases(await virsh(['net-dhcp-leases', n.libvirtName!]).catch(() => ''))
          : new Map<string, string>();
        status[n.id] = {
          ...runtime.get(n.id)!,
          vms: onThis.map(({ vm, nic }) => {
            const mac = nic.mac.toLowerCase();
            return { id: vm.id, name: vm.name, status: vm.status, mac, ip: staticIp.get(mac) ?? leases.get(mac), onlyIn: nic.onlyIn };
          }),
        };
      }
    }
    res.json({ status });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

// ─── Managed bridges ──────────────────────────────────────────────────────────

// The live state of every managed bridge: whether its NIC is on it, and why not if not.
// From sysfs and what the last pass found, so it costs libvirt nothing however often it is read.
networksRouter.get('/bridge/status', async (_req, res) => {
  try {
    const runtime = await readBridgeRuntime((await networkService.listNetworks()).filter(isManagedBridge));
    res.json({ status: Object.fromEntries(runtime) });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

// Which VMs are on each network, running or not: what the delete dialog waits for. If libvirt
// can't say this fails, and the delete itself, which asks again, refuses.
networksRouter.get('/connected', async (_req, res) => {
  try {
    const networks = await networkService.listNetworks();
    const vms = await vmService.listVmsWithNics(networks);
    res.json({
      connected: Object.fromEntries(networks.map((n) => {
        const on = vms.filter((vm) => vm.nics.some((nic) => nic.source === n.bridge)).map(({ id, name, status }) => ({ id, name, status: status as string }));
        const coming = networkService.vmsArriving(n).filter((name) => !on.some((vm) => vm.name === name));
        return [n.id, [...on, ...coming.map((name) => ({ id: '', name, status: 'adding' }))]];
      })),
    });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

/** For the activity log: a network, a VM and a port forward by what people call them. */
const ofNetwork = async (req: Request) => ({ subject: (await networkService.getNetwork(req.params.id))?.name ?? req.params.id });
const vmNamed = async (uuid: string) => ({ subject: (await findVm(uuid).catch(() => null))?.name ?? uuid, subjectUuid: uuid });
const ofVm = (req: Request) => vmNamed(String(req.body?.vmUuid));
const inWords = ({ hostPort, protocol, vmIp, vmPort, description }: PortForward) => `Host port ${hostPort}/${protocol} to ${vmIp}:${vmPort}${description ? ` (${description})` : ''}`;
const ofForward = async (req: Request) => {
  const forward = (await portForwardService.listPortForwards()).find((f) => f.id === req.params.forwardId);
  return forward ? { ...await vmNamed(forward.vmUuid), output: inWords(forward) } : { subject: req.params.forwardId };
};

// Remote hosts are the one thing about a VXLAN that changes after it is made.
networksRouter.put('/:id/peers', logged('network.vxlan.peers', ofNetwork, ({ network }) => `Remote hosts: ${(network as Network).peers?.join(', ') || 'none'}`), async (req, res) => {
  try {
    const { peers } = req.body as { peers?: unknown };
    // Missing is not "none": emptying the list takes a tunnel down.
    if (peers === undefined || peers === null) return res.status(400).json({ error: 'peers is required: a list of IPv4 addresses, empty for none' });
    res.json({ network: await networkService.updateVxlanPeers(req.params.id, peers) });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

networksRouter.get('/', async (_req, res) => {
  try {
    const networks = await networkService.listNetworks();
    res.json({ networks });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

networksRouter.get('/:id', async (req, res) => {
  try {
    const network = await networkService.getNetwork(req.params.id);
    if (!network) return res.status(404).json({ error: 'Network not found' });
    const ips = await networkService.getNetworkIpStatus(req.params.id);
    res.json({ network, ips });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

const asMade = ({ network }: Record<string, unknown>) => {
  const { type, vni, vxlanPort, mtu, ipMode, cidr, peers } = network as Network;
  return type === 'vxlan'
    ? `type=vxlan id=${vni} port=${vxlanPort ?? VXLAN_DEFAULT_PORT} mtu=${mtu} addresses=${ipMode}${cidr ? ` cidr=${cidr}` : ''} remote hosts=${peers?.length ?? 0}`
    : `type=${type}${cidr ? ` cidr=${cidr}` : ''}`;
};
networksRouter.post('/', logged('network.create', (req) => ({ subject: String(req.body?.name) }), asMade), async (req, res) => {
  try {
    const { name, type, cidr, gateway, dns, ipMode, physicalNic, bridge: existingBridgeName, vni, peers, mtu, port } = req.body;
    // A VXLAN can do without a CIDR: with ipMode "none" it has no addresses at all.
    if (!name || !type || (!cidr && type !== 'vxlan')) {
      return res.status(400).json({ error: 'name, type, and cidr are required' });
    }
    // gateway is interpolated into the libvirt network XML, so it has to be a
    // real address before it goes anywhere near the service layer.
    if (gateway) {
      try {
        validateIpv4(gateway);
      } catch (err) {
        return res.status(400).json({ error: err instanceof ValidationError ? err.message : 'Invalid gateway' });
      }
    }

    let network: networkService.Network;

    if (type === 'nat') {
      network = await networkService.createNatNetwork({ name, cidr, gateway, dns });
    } else if (type === 'vxlan') {
      network = await networkService.createVxlanNetwork({ name, vni, ipMode: ipMode ?? 'dhcp', cidr, gateway, peers, mtu, port });
    } else if (type === 'bridge') {
      if (!gateway) {
        return res.status(400).json({ error: 'gateway is required for bridge networks' });
      }
      const mode: networkService.BridgeIpMode = ipMode === 'dhcp' ? 'dhcp' : 'static';
      network = await networkService.createBridgeNetwork({
        name, cidr, gateway, dns,
        ipMode: mode,
        physicalNic: physicalNic || undefined,
      });
    } else if (type === 'existing-bridge') {
      if (!gateway) {
        return res.status(400).json({ error: 'gateway is required for bridge networks' });
      }
      if (!existingBridgeName) {
        return res.status(400).json({ error: 'bridge name is required for existing-bridge networks' });
      }
      const mode: networkService.BridgeIpMode = ipMode === 'dhcp' ? 'dhcp' : 'static';
      network = await networkService.createExistingBridgeNetwork({
        name, cidr, gateway, dns,
        ipMode: mode,
        bridge: existingBridgeName,
      });
    } else {
      return res.status(400).json({ error: 'type must be "nat", "bridge", "existing-bridge", or "vxlan"' });
    }

    res.status(201).json({ network });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

networksRouter.delete('/:id', logged('network.delete', ofNetwork), async (req, res) => {
  try {
    await networkService.deleteNetwork(req.params.id);
    res.json({ ok: true });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

// Port forwards — NAT networks only

networksRouter.get('/:id/port-forwards', async (req, res) => {
  try {
    const forwards = await portForwardService.listPortForwards(req.params.id);
    res.json({ forwards });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

networksRouter.post('/:id/port-forwards', logged('network.port-forward.create', ofVm, ({ forward }) => inWords(forward as PortForward)), async (req, res) => {
  try {
    const { vmUuid, mac, protocol, hostPort, vmPort, description, sourceNat } = req.body;
    if (!vmUuid || !mac || !protocol || !hostPort || !vmPort) {
      return res.status(400).json({ error: 'vmUuid, mac, protocol, hostPort, and vmPort are required' });
    }
    if (protocol !== 'tcp' && protocol !== 'udp') {
      return res.status(400).json({ error: 'protocol must be "tcp" or "udp"' });
    }
    const forward = await portForwardService.createPortForward({
      networkId: req.params.id,
      vmUuid,
      mac,
      protocol,
      hostPort: Number(hostPort),
      vmPort: Number(vmPort),
      description,
      sourceNat: typeof sourceNat === 'boolean' ? sourceNat : undefined,
    });
    res.status(201).json({ forward });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

const seenFrom = ({ forward }: Record<string, unknown>) => ((forward as PortForward).sourceNat
  ? "The VM sees the network's gateway as the client, and answers through this NIC"
  : "The VM sees the client's address, and answers by its own routes");
networksRouter.patch('/:id/port-forwards/:forwardId', logged('network.port-forward.update', ofForward, seenFrom), async (req, res) => {
  const { sourceNat } = req.body as { sourceNat?: unknown };
  if (typeof sourceNat !== 'boolean') return res.status(400).json({ error: 'sourceNat must be true or false' });
  try {
    res.json({ forward: await portForwardService.setForwardSourceNat(req.params.forwardId, sourceNat) });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

networksRouter.delete('/:id/port-forwards/:forwardId', logged('network.port-forward.delete', ofForward), async (req, res) => {
  try {
    await portForwardService.deletePortForward(req.params.forwardId);
    res.json({ ok: true });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

// Undone with DELETE /api/vms/:uuid/reservations/:mac.
networksRouter.post('/:id/reserve', logged('vm.nic.lock-ip', ofVm, ({ ip }) => `${ip as string} is reserved for it`), async (req, res) => {
  try {
    const { vmUuid, mac } = req.body as { vmUuid: string; mac: string };
    if (!vmUuid || !mac) return res.status(400).json({ error: 'vmUuid and mac are required' });
    const ip = await portForwardService.reserveVmIp(req.params.id, vmUuid, mac);
    res.json({ ip });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});
