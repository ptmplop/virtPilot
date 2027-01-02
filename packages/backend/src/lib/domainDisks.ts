// Reads the <disk> elements of a libvirt domain. From the definition rather than
// from `virsh domblklist`, whose table can't be split: a path may have spaces.

export interface DomainDisk {
  target: string;
  device: 'disk' | 'cdrom';
  bus: string;
  /** The file or device it reads, or `pool/volume` or `protocol:name` for one that is given that way. Empty for a drive with no disc in it. */
  source: string;
  /** What the source is to libvirt: 'file', 'block', 'network', 'volume'. */
  sourceType: string;
  /** libvirt starts the VM without it if it isn't there. */
  optional?: true;
  /** How the image is read: 'qcow2', 'raw'. */
  format: string;
  bootOrder?: number;
  /** What a running VM's disk is layered on, nearest first, as far as libvirt has looked. */
  under: string[];
  /** What is written to it is being merged into the image underneath, which has all of it once this says 'copied'. */
  merging?: 'copying' | 'copied';
  /** The element itself. */
  xml: string;
}

export function unescapeXml(s: string): string {
  return s.replace(/&(?:amp|lt|gt|quot|apos|#(\d+)|#x([0-9a-f]+));/gi, (entity, dec?: string, hex?: string) => {
    if (dec) return String.fromCodePoint(Number(dec));
    if (hex) return String.fromCodePoint(parseInt(hex, 16));
    return ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" } as Record<string, string>)[entity.toLowerCase()] ?? entity;
  });
}

function attribute(tag: string | undefined, name: string): string | undefined {
  const value = tag?.match(new RegExp(`\\b${name}=(['"])(.*?)\\1`))?.[2];
  return value === undefined ? undefined : unescapeXml(value);
}

function sourceOf(tag: string | undefined): string {
  const [volume, name] = [attribute(tag, 'volume'), attribute(tag, 'name')];
  const elsewhere = name !== undefined ? `${attribute(tag, 'protocol')}:${name}` : volume !== undefined ? `${attribute(tag, 'pool')}/${volume}` : '';
  return attribute(tag, 'file') ?? attribute(tag, 'dev') ?? elsewhere;
}

/** Whether it is a disk kept in a file, which is what VirtPilot makes and all it can snapshot, grow or move. */
export const isImage = (disk: DomainDisk): boolean => disk.device === 'disk' && disk.sourceType === 'file' && disk.source.startsWith('/');

/** A disk that is given by a pool and a volume, by what `virsh vol-path` says that is: another VM can have it by that. */
export function volumeAt(disk: DomainDisk, found: string): DomainDisk {
  if (found.startsWith('/')) return { ...disk, source: found, sourceType: found.startsWith('/dev/') ? 'block' : 'file' };
  // Ceph's, by the name that it has there. Every other kind has an address in front.
  return /^[^/:]+\/[^/:]+$/.test(found) ? { ...disk, source: `rbd:${found}`, sourceType: 'network' } : disk;
}

/** What a disk is that isn't an image file, for a person. */
export function whatItIs({ target, source, sourceType }: DomainDisk): string {
  const what = { volume: `a volume in the storage pool ${source.split('/')[0]}`, block: `the device ${source}`, network: 'on a server' }[sourceType];
  return what ? `${target} (${what})` : target;
}

/** What `parseDomainDisks` leaves out. libvirt has to be told to as well, or it takes "every disk" to mean these too. */
export const otherTargets = (xml: string): string[] =>
  [...xml.matchAll(/<disk\b[^>]*\bdevice=['"](?:floppy|lun)['"][^>]*>[\s\S]*?<\/disk>/g)].flatMap(([block]) => attribute(block.match(/<target\b[^>]*>/)?.[0], 'dev') ?? []);

/** The disks and drives of a domain, in its own order. Floppies and passed-through LUNs are left out. */
export function parseDomainDisks(xml: string): DomainDisk[] {
  const disks: DomainDisk[] = [];
  for (const [block] of xml.matchAll(/<disk\b[^>]*>[\s\S]*?<\/disk>/g)) {
    const open = block.match(/^<disk\b[^>]*>/)?.[0];
    const device = attribute(open, 'device') ?? 'disk';
    if (device !== 'disk' && device !== 'cdrom') continue;
    // What it is layered on, and what a running copy job writes to, carry sources of their own.
    const chain = block.match(/<backingStore\b[^>]*[^/]>[\s\S]*<\/backingStore>/)?.[0] ?? '';
    const own = block.replace(chain, '').replace(/<mirror\b[^>]*>[\s\S]*?<\/mirror>/g, '');
    const target = own.match(/<target\b[^>]*>/)?.[0];
    const name = attribute(target, 'dev');
    if (!name) continue;
    const order = Number(attribute(own.match(/<boot\b[^>]*>/)?.[0], 'order'));
    const from = own.match(/<source\b[^>]*>/)?.[0];
    const mirror = block.match(/<mirror\b[^>]*>/)?.[0];
    disks.push({
      target: name,
      device,
      bus: attribute(target, 'bus') ?? '',
      source: sourceOf(from),
      sourceType: attribute(open, 'type') ?? 'file',
      format: attribute(own.match(/<driver\b[^>]*>/)?.[0], 'type') ?? 'raw',
      ...(order > 0 ? { bootOrder: order } : {}),
      ...(attribute(from, 'startupPolicy') === 'optional' ? { optional: true } : {}),
      under: [...chain.matchAll(/<source\b[^>]*>/g)].map(([tag]) => sourceOf(tag)).filter(Boolean),
      ...(attribute(mirror, 'job') === 'active-commit' ? { merging: attribute(mirror, 'ready') === 'yes' ? 'copied' : 'copying' } : {}),
      xml: block,
    });
  }
  return disks;
}
