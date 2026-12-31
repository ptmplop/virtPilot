// Addresses and ranges as the allowlist in Settings takes them, IPv4 and IPv6. The server has the
// last word: this is for what the page says before anything is saved.

interface Range { value: bigint; bits: number; prefix: number }

function parseAddress(text: string): { value: bigint; bits: number } | null {
  const parts = text.split('.');
  if (parts.length === 4 && parts.every((p) => /^(?:0|[1-9]\d{0,2})$/.test(p) && Number(p) <= 255)) {
    return { value: parts.reduce((n, p) => (n << 8n) | BigInt(p), 0n), bits: 32 };
  }
  if (!/^[0-9a-f:.]*:[0-9a-f:.]*$/i.test(text)) return null;
  let host: string;
  try {
    host = new URL(`http://[${text}]`).hostname.slice(1, -1); // every way of writing it, as one
  } catch {
    return null;
  }
  const [left, right] = host.split('::').map((half) => (half ? half.split(':') : []));
  const groups = right ? [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right] : left;
  return { value: groups.reduce((n, g) => (n << 16n) | BigInt(`0x${g}`), 0n), bits: 128 };
}

function parseRange(entry: string): Range | null {
  const [address, prefixText, ...rest] = entry.split('/');
  const parsed = parseAddress(address);
  if (!parsed || rest.length > 0 || (prefixText !== undefined && !/^\d{1,3}$/.test(prefixText))) return null;
  const prefix = prefixText === undefined ? parsed.bits : Number(prefixText);
  if (prefix > parsed.bits) return null;
  // ::ffff:a.b.c.d is an IPv4 address in IPv6's clothes.
  if (parsed.bits === 128 && prefix >= 96 && parsed.value >> 32n === 0xffffn) return { value: parsed.value & 0xffffffffn, bits: 32, prefix: prefix - 96 };
  return { ...parsed, prefix };
}

export const isIpRange = (entry: string): boolean => parseRange(entry) !== null;

/** Whether an entry, an address or a range, takes in an address. */
export function covers(entry: string, address: string): boolean {
  const [range, client] = [parseRange(entry), parseRange(address)];
  if (!range || !client || range.bits !== client.bits) return false;
  const rest = BigInt(range.bits - range.prefix);
  return range.value >> rest === client.value >> rest;
}
