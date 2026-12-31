// Strict input validators for values that flow into shell commands, libvirt,
// iptables, file paths, and similar trust boundaries. Every validator either
// returns the value unchanged or throws — never silently mutates.

const VM_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
// RFC 4122 lowercase hyphenated UUID. Used as the storage identity for VMs.
const VM_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NETWORK_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const SNAPSHOT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const BRIDGE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,15}$/;
const NIC_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,15}$/;
const DISK_TARGET_RE = /^(?:hd|sd|vd|xvd)[a-z](?:[a-z0-9]{0,2})?$/;
// What QEMU emulates on x86. libvirt takes any word here and lets the VM fail to start instead.
const NIC_MODELS = ['virtio', 'virtio-transitional', 'virtio-non-transitional', 'e1000e', 'e1000', 'igb', 'rtl8139', 'vmxnet3', 'pcnet', 'ne2k_pci', 'i82559er', 'tulip', 'usb-net'];
const MAC_RE = /^[0-9a-fA-F]{2}(?::[0-9a-fA-F]{2}){5}$/;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const IPV4_CIDR_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/;
// Shape only — each port's 1-65535 bound is enforced numerically in
// validatePortRange. A regex that also pins the range is unreadable and easy to
// get subtly wrong.
const PORT_RANGE_RE = /^\d{1,5}(?:[:\-]\d{1,5})?(?:,\d{1,5}(?:[:\-]\d{1,5})?)*$/;
const ICMP_TYPE_RE = /^(\d{1,3})(?:\/\d{1,3})?$/;
const FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;

// Read by whoever sent the value, so each names the field and what it takes in words.
export class ValidationError extends Error {
  constructor(field: string, value: unknown, reason = 'invalid format') {
    const got = value === undefined ? 'nothing' : (JSON.stringify(value) ?? String(value));
    super(`Invalid ${field}: ${reason} (got ${got.length > 120 ? `${got.slice(0, 117)}...` : got})`);
    this.name = 'ValidationError';
  }
}

function check(re: RegExp, field: string, value: unknown, reason?: string): string {
  if (typeof value !== 'string' || !re.test(value)) throw new ValidationError(field, value, reason);
  return value;
}

const PLAIN_NAME = 'must start with a letter or number and contain only letters, numbers, dots, hyphens and underscores';

export const validateVmName = (v: unknown): string => check(VM_NAME_RE, 'VM name', v, `${PLAIN_NAME}, at most 63 characters`);
export const validateVmUuid = (v: unknown): string => {
  if (typeof v !== 'string') throw new ValidationError('VM UUID', v);
  const lower = v.toLowerCase();
  if (!VM_UUID_RE.test(lower)) throw new ValidationError('VM UUID', v);
  return lower;
};
export const validateNetworkName = (v: unknown): string => check(NETWORK_NAME_RE, 'network name', v, `${PLAIN_NAME}, at most 63 characters`);
export const validateSnapshotName = (v: unknown): string => check(SNAPSHOT_NAME_RE, 'snapshot name', v, `${PLAIN_NAME}, at most 63 characters`);
export const validateBridgeName = (v: unknown): string => check(BRIDGE_NAME_RE, 'bridge name', v, `${PLAIN_NAME}, at most 16 characters`);
export const validateNicName = (v: unknown): string => check(NIC_NAME_RE, 'NIC name', v);
export const validateDiskTarget = (v: unknown): string => check(DISK_TARGET_RE, 'disk target', v, 'must be a device name such as vdb or sdb');
export const validateNicModel = (v: unknown): string => {
  if (typeof v !== 'string' || !NIC_MODELS.includes(v)) throw new ValidationError('NIC model', v, `must be one of ${NIC_MODELS.join(', ')}`);
  return v;
};
/** A NIC's limit in KiB a second. 0, or nothing at all, is no limit. */
export const validateRate = (v: unknown, field: string): number => (v === undefined || v === null || v === '' ? 0 : wholeNumber(v, 0, 100_000_000, field));
export const validateMac = (v: unknown): string => {
  const s = check(MAC_RE, 'MAC address', v, 'must look like 52:54:00:12:34:56');
  return s.toLowerCase();
};
export const validateIpv4 = (v: unknown): string => {
  if (typeof v !== 'string') throw new ValidationError('address', v, 'must be an IPv4 address');
  const m = v.match(IPV4_RE);
  if (!m) throw new ValidationError('address', v, 'must be an IPv4 address');
  for (let i = 1; i <= 4; i++) {
    const n = Number(m[i]);
    if (!Number.isInteger(n) || n < 0 || n > 255) throw new ValidationError('address', v, 'each number must be from 0 to 255');
  }
  return v;
};
export const validateIpv4Cidr = (v: unknown): string => {
  if (typeof v !== 'string') throw new ValidationError('network range', v, 'must look like 10.0.2.0/24');
  const m = v.match(IPV4_CIDR_RE);
  if (!m) throw new ValidationError('network range', v, 'must look like 10.0.2.0/24');
  for (let i = 1; i <= 4; i++) {
    const n = Number(m[i]);
    if (!Number.isInteger(n) || n < 0 || n > 255) throw new ValidationError('network range', v, 'each number must be from 0 to 255');
  }
  const prefix = Number(m[5]);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) throw new ValidationError('network range', v, 'the part after the slash must be from 0 to 32');
  return v;
};
export const validateIpv4OrCidr = (v: unknown): string => {
  if (typeof v !== 'string') throw new ValidationError('address', v, 'must be an IPv4 address or a range such as 10.0.2.0/24');
  if (IPV4_RE.test(v)) return validateIpv4(v);
  return validateIpv4Cidr(v);
};
export const validatePort = (v: unknown): number => {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new ValidationError('port', v, 'must be a whole number from 1 to 65535');
  return n;
};
// Accepts `80`, `80-90`, `80:90` and comma-separated combinations. Ports are
// bounded to 1-65535 because iptables rejects 0 and anything above 65535 — and
// an out-of-range value that only fails inside iptables would do so mid-apply,
// after the live chains had already been touched.
// Deliberately NOT capped on the number of entries: the kernel's multiport
// match tops out at 15, but existing firewall.json files may already hold
// longer lists and must still load. That cap lives at rule-build time, where it
// can produce a clear error before anything is torn down.
export const validatePortRange = (v: unknown): string => {
  const s = check(PORT_RANGE_RE, 'port', v, 'must be a port, a range such as 80-90, or several with commas between');
  for (const part of s.split(',')) {
    const bounds = part.split(/[:\-]/).map(Number);
    for (const n of bounds) {
      if (!Number.isInteger(n) || n < 1 || n > 65535) {
        throw new ValidationError('port', v, 'must be from 1 to 65535');
      }
    }
    if (bounds.length === 2 && bounds[0] > bounds[1]) {
      throw new ValidationError('port', v, 'range start is above its end');
    }
  }
  return s;
};
export const validateIcmpType = (v: unknown): string => check(ICMP_TYPE_RE, 'ICMP type', v);
export const validateProtocol = (v: unknown): 'tcp' | 'udp' | 'icmp' | 'all' => {
  if (v === 'tcp' || v === 'udp' || v === 'icmp' || v === 'all') return v;
  throw new ValidationError('protocol', v, 'must be tcp, udp, icmp or all');
};
export const validateFilename = (v: unknown): string => check(FILENAME_RE, 'file name', v, PLAIN_NAME);
export const isFilename = (name: string): boolean => FILENAME_RE.test(name);
// `null`, `''`, `true` and `[5]` are all numbers to Number(). None of them is one anybody sent.
function wholeNumber(v: unknown, min: number, max: number, field: string): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : NaN;
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ValidationError(field, v, max === Number.MAX_SAFE_INTEGER ? `must be a whole number, ${min} or more` : `must be a whole number from ${min} to ${max}`);
  }
  return n;
}
export const validatePositiveInt = (v: unknown, max = Number.MAX_SAFE_INTEGER, field = 'number'): number => wholeNumber(v, 1, max, field);
export const validateNonNegativeInt = (v: unknown, max = Number.MAX_SAFE_INTEGER, field = 'number'): number => wholeNumber(v, 0, max, field);

// XML-escape a string for safe inclusion as text content or attribute value.
// libvirt parses domain XML strictly; we still escape defensively because user-
// supplied values (VM name, hostname, MAC) flow into the templates we generate.
export function escapeXml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => {
    switch (c) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      case "'": return '&apos;';
      default: return c;
    }
  });
}

// Reject paths that try to escape a parent dir (../) or are absolute. Used as
// a defence-in-depth check after path.basename() normalisation.
export function ensureWithinDir(parent: string, candidate: string): string {
  const path = require('path') as typeof import('path');
  const resolved = path.resolve(parent, candidate);
  const parentResolved = path.resolve(parent);
  if (resolved !== parentResolved && !resolved.startsWith(parentResolved + path.sep)) {
    throw new ValidationError('path', candidate, 'escapes parent directory');
  }
  return resolved;
}
