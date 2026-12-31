// Which ports the host itself is listening on, from `ss -H -l -n -t` (or -u).
// A port forward is applied before the host sees the packet, so one on a port
// the host uses takes that service away: on 22, SSH, and with it the way to
// undo the forward.

export interface Listener {
  /** `*` for every address. */
  address: string;
  /** Set when the socket is tied to one interface, as DHCP on a bridge is. */
  iface: string | null;
  port: number;
}

export function parseListeners(out: string): Listener[] {
  return out.split('\n').flatMap((line) => {
    // LISTEN 0  4096  127.0.0.53%lo:53  0.0.0.0:*
    const local = line.trim().split(/\s+/)[3] ?? '';
    const m = local.match(/^(.*):(\d+)$/);
    if (!m) return [];
    const [host, iface = null] = m[1].replace(/^\[|\]$/g, '').split('%') as [string, string?];
    const bare = host.replace(/\]$/, '');
    return [{ address: bare === '0.0.0.0' || bare === '::' || bare === '*' ? '*' : bare.replace(/^::ffff:/, ''), iface, port: Number(m[2]) }];
  });
}

/** Whether what arrives on `uplink` for this port has a service on the host waiting for it. */
export function hostListensOn(listeners: readonly Listener[], port: number, uplink: { iface: string | null; addresses: readonly string[] }): boolean {
  return listeners.some((l) => l.port === port
    && (l.iface === null || uplink.iface === null || l.iface === uplink.iface)
    && (l.address === '*' || uplink.addresses.includes(l.address)));
}
