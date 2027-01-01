// NetworkManager, which looks after the network on Ubuntu Desktop, takes what VirtPilot makes for something of its own.
// It asks for an address on every network card it finds, VirtPilot's too: at boot it is there first, and a card with an
// address stays with the host, so the VMs on that bridge are cut off. Where nobody answers, it takes the card off the
// bridge each time it gives up, every 45 s (measured on 1.46). And `nmcli networking off` takes the gateway's address
// off a NAT network's bridge, for good. So it is told to leave alone what is ours, in a file of our own.

import { isManagedBridgeName } from './managedBridge.js';
import { vxlanBridgeName, vxlanDeviceName } from './vxlan.js';

export const NETWORK_MANAGER_FILE = '/etc/NetworkManager/conf.d/virtpilot.conf';

/**
 * 'busy': it has given the card an address, or is asking for one. 'unplugged': it will as soon as there is a cable.
 * 'waiting': nobody answered, and it will ask again. 'idle': somebody disconnected the card, or deleted what it would
 * do with it. 'unknown': it runs, and didn't say.
 */
export type NetworkManagerState = 'none' | 'idle' | 'waiting' | 'unplugged' | 'busy' | 'unknown';

/** Each on a line of its own in the answer of `nmcli -g <these> device show <nic>`. */
export const NETWORK_MANAGER_FIELDS = 'GENERAL.STATE,GENERAL.AUTOCONNECT,CONNECTIONS.AVAILABLE-CONNECTIONS';

/**
 * A state is a number, and words for it: 10 is a device it leaves alone, 20 one without a cable, 30 one that is
 * disconnected, and 120 one that got nowhere. After three minutes without a DHCP server the host's own card is at 30
 * too, so that alone doesn't say that somebody let go of it (measured). What is under /run/NetworkManager/devices is
 * written later than it happens.
 */
export function parseNetworkManagerState(said: string): NetworkManagerState {
  const [state, autoconnect, ...connections] = said.split('\n').map((line) => line.trim());
  const code = parseInt(state, 10);
  if (!(code >= 10)) return 'unknown';
  if (code === 10) return 'none';
  if (code !== 20 && code !== 30 && code !== 120) return 'busy';
  if (autoconnect === 'no') return 'idle';
  if (code === 20) return 'unplugged';
  return connections.some(Boolean) ? 'waiting' : 'idle';
}

/** On one line in the answer of `nmcli -g <these> general status`. */
export const NETWORK_MANAGER_AT_WORK_FIELDS = 'STARTUP,NETWORKING';

/**
 * Whether its word for a card can be gone by. With networking switched off, as while a laptop sleeps, it has taken the
 * address off every card and calls them unmanaged (measured), and while it starts it has yet to come to some.
 */
export function isAtWork(said: string): boolean {
  return said.trim() === 'started:enabled';
}

/**
 * What a card is called in the file, from `ip -j link show dev <nic>` and its addr_assign_type in sysfs. Its own address,
 * as a name can be another card's after one was added to the host, such as the one the host is reached by. A VLAN on it
 * has that address too, and isn't meant (measured). One that gets another address at every boot (1, as some virtual
 * functions do) has only its name.
 */
export function nicSpec(nic: string, linkJson: string, assignType: string): string | null {
  const [link] = JSON.parse(linkJson) as Array<{ address?: string; permaddr?: string } | undefined>;
  const spec = assignType.trim() === '1' ? `interface-name:${nic}` : `mac:${(link?.permaddr ?? link?.address ?? '').toLowerCase()}`;
  return NIC_SPEC.test(spec) ? spec : null;
}

const NIC_SPEC = /^(mac:[0-9a-f]{2}(:[0-9a-f]{2}){5}|interface-name:[A-Za-z0-9_.-]{1,15})$/;

/**
 * What the file has to say: VirtPilot's bridges and tunnels, and the cards that a bridge has been given, each from when
 * it goes on its bridge, and for as long as its network is on record. Nothing may be in it that isn't ours, such as the
 * host's own bridge in an old record, as that goes down with its addresses at once and stays down (measured). Nor what
 * can be in use when it goes again, as the VMs' taps would be: NetworkManager then takes it off its bridge, and its
 * addresses with it (measured).
 */
export function networkManagerFile(networks: ReadonlyArray<{ type: string; bridge: string; vni?: number; nicSpec?: string }>): string {
  const names = networks.flatMap((n) => {
    if (n.vni !== undefined) return [`interface-name:${vxlanBridgeName(n.vni)}`, `interface-name:${vxlanDeviceName(n.vni)}`];
    if (n.type === 'existing-bridge' || !isManagedBridgeName(n.bridge)) return [];
    return [`interface-name:${n.bridge}`, ...(n.type === 'bridge' && n.nicSpec && NIC_SPEC.test(n.nicSpec) ? [n.nicSpec] : [])];
  });
  return `# Written by VirtPilot, which looks after these itself. A network card goes back to NetworkManager with the
# deletion of the network that has it.
[keyfile]
unmanaged-devices+=${[...new Set(names)].sort().join(';')}
`;
}
