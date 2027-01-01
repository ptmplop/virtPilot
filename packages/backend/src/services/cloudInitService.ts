import fs from 'fs/promises';
import path from 'path';
import { config } from '../config.js';
import { type TraceEntry, execTraced } from './traceService.js';
import { validateVmUuid, validateMac } from '../lib/validate.js';
import { parseCidr, type Network } from './networkService.js';
import { badRequest } from '../lib/httpError.js';
import { sha512crypt } from '../lib/sha512crypt.js';

export type NicIpConfig =
  | { mode: 'dhcp' }
  /** gateway may be empty and dns may be empty: a VXLAN needs neither. */
  | { mode: 'static'; ip: string; prefix: number; gateway: string; dns: string[] };

export interface NicCloudInit {
  mac: string;
  ipConfig: NicIpConfig;
  isPrimary: boolean;
  /** A VXLAN's MTU. Any NIC model takes it this way. */
  mtu?: number;
  /** The guest's boot must not wait for this NIC to get an address. */
  optional?: boolean;
}

/**
 * How a NIC on `network` is set up inside the guest. A VXLAN NIC is never worth
 * holding a guest's boot for: `optional` tells netplan so. Renderers without it wait
 * for their DHCP client to give up (Alpine measured 60 s), which on a VXLAN with no
 * VirtPilot addressing is still worth it, because a router VM or another host may
 * well answer.
 */
export function nicCloudInitFor(network: Network, mac: string, isPrimary: boolean, staticIp?: string): NicCloudInit {
  const vxlan = network.type === 'vxlan' ? { mtu: network.mtu, optional: true } : {};
  if (!staticIp) return { mac, isPrimary, ipConfig: { mode: 'dhcp' }, ...vxlan };
  const { prefix } = parseCidr(network.cidr);
  return { mac, isPrimary, ipConfig: { mode: 'static', ip: staticIp, prefix, gateway: network.gateway, dns: network.dns }, ...vxlan };
}

interface CloudInitConfig {
  hostname: string;
  username: string;
  /** Without one, the guest keeps what its disk has. */
  password: string;
  sshKeys?: string[];
  nics: NicCloudInit[];
  /** The disk is a copy of a VM's: its user is there already, maybe with a password nobody here knows. */
  copied?: boolean;
}

// Quote a value as a YAML double-quoted scalar. Escapes the few characters
// YAML treats specially inside "..." and rejects control chars (which would
// otherwise allow newline injection — the operator could craft a hostname
// like `foo\nrunner: rm -rf /` to insert arbitrary cloud-init keys).
function yamlQuote(value: string): string {
  if (typeof value !== 'string') throw badRequest('Cloud-init values must be text');
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x08\x0a-\x1f\x7f]/.test(value)) {
    throw badRequest('Cloud-init values must not contain control characters');
  }
  // Escape backslashes and double-quotes only — those are the meaningful
  // metacharacters in a YAML double-quoted scalar.
  return '"' + value.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

function validateHostname(s: unknown): string {
  if (typeof s !== 'string' || s.length === 0 || s.length > 253) {
    throw badRequest('Invalid hostname: must be 1 to 253 characters');
  }
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/.test(s)) {
    throw badRequest('Invalid hostname: use letters, numbers and hyphens, with dots between the parts');
  }
  return s;
}

function validateLinuxUser(s: unknown): string {
  if (typeof s !== 'string' || !/^[a-z_][a-z0-9_-]{0,31}$/.test(s)) {
    throw badRequest('Invalid username: start with a lowercase letter or underscore, then lowercase letters, numbers, hyphens and underscores, at most 32 characters');
  }
  return s;
}

function validateSshKey(line: string): string {
  // Same anti-injection rules as the dedicated /api/ssh-keys route. Newlines
  // would let an attacker inject `command="..."` lines into authorized_keys.
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x08\x0a-\x1f\x7f]/.test(line)) throw badRequest('An SSH key must be on one line');
  if (!/^(ssh-rsa|ssh-dss|ssh-ed25519|ssh-ed448|ecdsa-sha2-nistp(?:256|384|521)|sk-[a-z0-9-]+@openssh\.com) [A-Za-z0-9+/]+={0,2}( [^\r\n]+)?$/.test(line)) {
    throw badRequest('Invalid SSH public key: paste the whole line from a .pub file');
  }
  return line;
}

/** In bytes. Alpine's crypt(3) takes no more, and the work of hashing one grows with the square of its length. */
export const LONGEST_PASSWORD = 256;

export function validateGuestPassword(s: unknown): string {
  // Nobody could type a control character where the guest asks for it.
  // eslint-disable-next-line no-control-regex
  if (typeof s !== 'string' || /[\x00-\x08\x0a-\x1f\x7f]/.test(s)) {
    throw badRequest('Invalid password: it must not contain control characters');
  }
  if (Buffer.byteLength(s) > LONGEST_PASSWORD) throw badRequest(`Invalid password: it must be at most ${LONGEST_PASSWORD} bytes long`);
  return s;
}

export function buildNetworkConfig(nics: NicCloudInit[]): string {
  const lines = ['version: 2', 'ethernets:'];

  nics.forEach((nic, idx) => {
    const key = `eth${idx}`;
    const mac = validateMac(nic.mac);
    lines.push(`  ${key}:`);
    lines.push(`    match:`);
    lines.push(`      macaddress: ${yamlQuote(mac)}`);
    lines.push(`    set-name: ${key}`);
    if (nic.mtu !== undefined) {
      const mtu = Number(nic.mtu);
      if (!Number.isInteger(mtu) || mtu <= 0) throw new Error('Invalid MTU');
      lines.push(`    mtu: ${mtu}`);
    }
    if (nic.optional) lines.push(`    optional: true`);

    if (nic.ipConfig.mode === 'dhcp') {
      lines.push(`    dhcp4: true`);
      // Not the machine-id systemd-networkd asks with by default: a copy of this VM has the same
      // one, and the DHCP server would give it this VM's address.
      lines.push(`    dhcp-identifier: mac`);
      if (!nic.isPrimary) {
        lines.push(`    dhcp4-overrides:`);
        lines.push(`      route-metric: 200`);
      }
    } else {
      const prefix = Number(nic.ipConfig.prefix);
      if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) throw new Error('Invalid prefix length');
      if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(nic.ipConfig.ip)) throw new Error('Invalid IPv4');
      if (nic.ipConfig.gateway && !/^\d{1,3}(\.\d{1,3}){3}$/.test(nic.ipConfig.gateway)) throw new Error('Invalid gateway');
      lines.push(`    addresses:`);
      lines.push(`      - ${yamlQuote(`${nic.ipConfig.ip}/${prefix}`)}`);
      if (nic.isPrimary && nic.ipConfig.gateway) {
        lines.push(`    routes:`);
        lines.push(`      - to: "0.0.0.0/0"`);
        lines.push(`        via: ${yamlQuote(nic.ipConfig.gateway)}`);
      }
      if (nic.ipConfig.dns.length > 0) {
        lines.push(`    nameservers:`);
        lines.push(`      addresses:`);
        nic.ipConfig.dns.forEach((d) => {
          if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(d) && !/^[0-9a-fA-F:]+$/.test(d)) throw new Error('Invalid DNS');
          lines.push(`        - ${yamlQuote(d)}`);
        });
      }
    }
  });

  return lines.join('\n');
}

/** Whether a file is the seed of a VM, of this host or, in a definition from a backup, of another. */
export const isSeed = (file: string): boolean => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}-seed\.iso$/.test(path.basename(file));

/**
 * What a copy is told that is to stay what its source is. A guest knows its network cards by their MAC
 * addresses, and a copy's are new, so with nothing at all it would come up without a network. That part
 * cloud-init does before any of its modules, and as none of those runs, nothing else in the guest changes.
 */
export const NETWORK_ONLY = `#cloud-config
preserve_hostname: true
cloud_init_modules: []
cloud_config_modules: []
cloud_final_modules: []
`;

export function buildUserData({ hostname, username, passwordHash, sshKeys, copied }: { hostname: string; username: string; passwordHash?: string; sshKeys: string[]; copied?: boolean }): string {
  const sshKeyLines = sshKeys.map((k) => `      - ${yamlQuote(k)}`).join('\n');
  return [
    '#cloud-config',
    `hostname: ${yamlQuote(hostname)}`,
    `manage_etc_hosts: true`,
    `users:`,
    `  - name: ${yamlQuote(username)}`,
    // Not a list: cloud-init before 24.2 takes one, but warns of it, which ends `cloud-init status --wait` with an error.
    `    sudo: "ALL=(ALL) NOPASSWD:ALL"`,
    `    shell: /bin/sh`,
    // Otherwise the user's password is locked. A new user without one has none to lock, and told
    // not to, cloud-init warns of it from 24.3 on.
    ...(passwordHash || copied ? [`    lock_passwd: false`] : []),
    // Taken by every cloud-init since 0.7.9, for a user who is on the disk already too. What was here
    // before 2.18.4 (`chpasswd: list:`, plain) is to go from cloud-init in 27.3, and until then ends
    // `cloud-init status --wait` with an error in the guest. Plain text would also have to pass the
    // guest's password rules, and one that doesn't stops cloud-init before the keys and sudo.
    ...(passwordHash ? [`    hashed_passwd: ${yamlQuote(passwordHash)}`] : []),
    ...(sshKeyLines ? [`    ssh_authorized_keys:\n${sshKeyLines}`] : []),
    `ssh_pwauth: True`,
    `package_update: false`,
    `runcmd:`,
    `  - sh -c 'command -v bash >/dev/null && chsh -s "$(command -v bash)" ${username} || true'`,
    // Alpine has doas in place of sudo, and without a rule for it nobody could become root there.
    `  - sh -c '! command -v sudo >/dev/null && [ -d /etc/doas.d ] && echo "permit nopass ${username}" > /etc/doas.d/virtpilot.conf || true'`,
    // Nor get in there without a password: its sshd has no PAM and takes a "!" for a locked account, key or not.
    // A "*" is no password either, and no lock. A template made from a VM can have the user with that VM's
    // password, which is locked by now ("!$6$...") and goes. On a copy it is theirs, and stays, unless it is
    // empty, with which any program in the guest could become this user, and root. That is what having none
    // came to up to 2.18.3 on Rocky, AlmaLinux and Fedora, and there it is stored like any other, as a hash.
    // So it is tried: with PAM's own check, as su refuses one that has expired, and as somebody who isn't
    // root, as that check doesn't know every hash (Ubuntu) or isn't there (Alpine). usermod gives it today's
    // date as well: with one that has expired nobody gets in by key either.
    ...(passwordHash ? [] : [`  - sh -c '{ ${copied
      ? `grep "^${username}:!*:" /etc/shadow || unix_chkpwd ${username} nullok </dev/null || echo | su -s /bin/sh nobody -c "su ${username} -c true"`
      : `grep "^${username}:!" /etc/shadow`}; } >/dev/null 2>&1 && { usermod -p "*" ${username} || sed -i "s/^${username}:[^:]*:/${username}:*:/" /etc/shadow; } || true'`]),
  ].join('\n');
}

export async function buildCloudInitIso(vmUuidRaw: string, cfg: CloudInitConfig, trace?: TraceEntry[]): Promise<string> {
  const vmUuid = validateVmUuid(vmUuidRaw);
  const hostname = validateHostname(cfg.hostname);
  const username = validateLinuxUser(cfg.username);
  const password = validateGuestPassword(cfg.password);
  const sshKeys = (cfg.sshKeys ?? []).map(validateSshKey);
  const userData = buildUserData({ hostname, username, passwordHash: password ? sha512crypt(password) : undefined, sshKeys, copied: cfg.copied });
  return writeSeed(vmUuid, `local-hostname: ${yamlQuote(hostname)}\n`, userData, cfg.nics, trace);
}

/** The seed of a copy that stays what its source is. */
export async function buildNetworkSeed(vmUuidRaw: string, nics: NicCloudInit[], trace?: TraceEntry[]): Promise<string> {
  return writeSeed(validateVmUuid(vmUuidRaw), '', NETWORK_ONLY, nics, trace);
}

async function writeSeed(vmUuid: string, metaData: string, userData: string, nics: NicCloudInit[], trace?: TraceEntry[]): Promise<string> {
  const dir = path.join(config.cloudInitDir, vmUuid);
  await fs.mkdir(dir, { recursive: true });

  // instance-id is the UUID — stable across renames so cloud-init never
  // re-runs user-data when the operator changes the VM's friendly name.
  await fs.writeFile(path.join(dir, 'meta-data'), `instance-id: ${yamlQuote(vmUuid)}\n${metaData}`, 'utf8');
  await fs.writeFile(path.join(dir, 'user-data'), userData, 'utf8');
  await fs.writeFile(path.join(dir, 'network-config'), buildNetworkConfig(nics), 'utf8');

  const isoPath = path.join(config.cloudInitDir, `${vmUuid}-seed.iso`);
  await execTraced(
    'genisoimage',
    [
      '-output', isoPath,
      '-volid', 'cidata',
      '-joliet',
      '-rock',
      path.join(dir, 'meta-data'),
      path.join(dir, 'user-data'),
      path.join(dir, 'network-config'),
    ],
    trace ?? [],
  );
  return isoPath;
}

// Removes everything we wrote into config.cloudInitDir for this VM.
// Best-effort: missing files are ignored.
export async function deleteCloudInitArtifacts(vmUuidRaw: string): Promise<void> {
  const vmUuid = validateVmUuid(vmUuidRaw);
  const dir = path.join(config.cloudInitDir, vmUuid);
  const seedIso = path.join(config.cloudInitDir, `${vmUuid}-seed.iso`);
  const domainXml = path.join(config.cloudInitDir, `${vmUuid}-domain.xml`);
  await Promise.all([
    fs.rm(dir, { recursive: true, force: true }).catch(() => {}),
    fs.unlink(seedIso).catch(() => {}),
    fs.unlink(domainXml).catch(() => {}),
  ]);
}
