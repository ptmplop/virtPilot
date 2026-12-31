// Changes to a libvirt definition, made as text so that whatever isn't being
// changed stays exactly as libvirt wrote it.

import { parseDomainDisks, type DomainDisk } from './domainDisks.js';
import { stripBackingStores } from './hostdevXml.js';
import { escapeXml } from './validate.js';

function editDisks(xml: string, edit: (block: string, disk: DomainDisk) => string): string {
  // Not "<disk .../>", which is how a snapshot lists the disks in it.
  return xml.replace(/<disk\b[^>]*[^>/]>[\s\S]*?<\/disk>/g, (block) => {
    const [disk] = parseDomainDisks(block);
    return disk ? edit(block, disk) : block;
  });
}

/** Points one disk at another file. What libvirt remembers of the old file's layers goes with it. */
export function withDiskSource(xml: string, target: string, file: string): string {
  return editDisks(xml, (block, disk) => (disk.target !== target ? block
    // A function, as "$" means something in a replacement string and is allowed in a path.
    : stripBackingStores(block).replace(/(<source\b[^>]*?\bfile=)(['"]).*?\2/, (_all, before: string, quote: string) => `${before}${quote}${escapeXml(file)}${quote}`)));
}

/** Empties every CD drive with one of these discs in it. The drives stay. */
export function withoutDiscs(xml: string, discs: readonly string[]): string {
  return editDisks(xml, (block, disk) => (disk.device === 'cdrom' && discs.includes(disk.source)
    ? stripBackingStores(block).replace(/[ \t]*<source\b(?:[^>]*\/>|[^>]*>[\s\S]*?<\/source>)\n?/, '')
    : block));
}

/** Boots from these disks and drives, in this order. With none, from whatever libvirt picks. */
export function withBootOrder(xml: string, order: readonly string[]): string {
  const without = xml.replace(/<boot dev=['"][^'"]+['"]\s*\/>\n?\s*/g, '').replace(/\s*<boot order=['"]?\d+['"]?[^>]*\/>/g, '');
  return editDisks(without, (block, disk) => {
    const at = order.indexOf(disk.target);
    return at < 0 ? block : block.replace(/<target\b[^>]*\/>/, (tag) => `${tag}\n      <boot order="${at + 1}"/>`);
  });
}

/**
 * The order for one start from its CD drive, or from its disks: what was asked for first, then
 * everything else as it was. Null if there is nothing of that kind to start from.
 */
export function orderForOnce(disks: readonly DomainDisk[], device: 'disk' | 'cdrom', isSeed: (file: string) => boolean): string[] | null {
  const able = disks.filter((d) => d.source && !isSeed(d.source)).sort((a, b) => (a.bootOrder ?? Infinity) - (b.bootOrder ?? Infinity));
  const first = able.filter((d) => d.device === device);
  return first.length === 0 ? null : [...first, ...able.filter((d) => d.device !== device)].map((d) => d.target);
}
