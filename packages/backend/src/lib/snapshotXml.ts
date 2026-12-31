// What libvirt keeps about a snapshot.

import { parseDomainDisks, unescapeXml, type DomainDisk } from './domainDisks.js';
import { escapeXml } from './validate.js';

export interface SnapshotRecord {
  name: string;
  /** The one libvirt has it after, or null for a first one. */
  parent: string | null;
  description: string;
  createdAt: string;
  /** libvirt's word for what is in it: 'running' has the memory too, 'disk-snapshot' and 'shutoff' only the disks. */
  state: string;
  /** The layers it started, one a disk: the image each disk had until then is what it goes back to. Empty for one kept inside the images. */
  layers: Array<{ target: string; file: string }>;
  /** The VM as it was then, ready to be defined again. */
  domainXml: string;
  disks: DomainDisk[];
}

const PARENT = /[ \t]*<parent>\s*<name>([^<]*)<\/name>\s*<\/parent>\n?/;

const textOf = (xml: string, tag: string): string => unescapeXml(xml.match(new RegExp(`<${tag}>([^<]*)</${tag}>`))?.[1] ?? '');

export function parseSnapshotXml(xml: string): SnapshotRecord {
  // A running VM is recorded twice. The inactive one is what it was defined with, without what only that run of it had.
  const inactive = xml.match(/<inactiveDomain\b([\s\S]*?)<\/inactiveDomain>/);
  const domainXml = inactive ? `<domain${inactive[1]}</domain>` : xml.match(/<domain\b[\s\S]*?<\/domain>/)?.[0] ?? '';
  const own = xml.replace(/<(domain|inactiveDomain)\b[\s\S]*<\/\1>/g, '');
  const layers = [...own.matchAll(/<disk\b([^>]*\bsnapshot=['"]external['"][^>]*)>([\s\S]*?)<\/disk>/g)].flatMap(([, open, inside]) => {
    const target = open.match(/\bname=(['"])(.*?)\1/)?.[2];
    const file = inside.match(/<source\b[^>]*?\bfile=(['"])(.*?)\1/)?.[2];
    return target && file ? [{ target: unescapeXml(target), file: unescapeXml(file) }] : [];
  });
  const parent = own.match(PARENT)?.[1];
  return {
    name: textOf(own, 'name'),
    parent: parent === undefined ? null : unescapeXml(parent),
    description: textOf(own, 'description'),
    createdAt: new Date(Number(textOf(own, 'creationTime')) * 1000).toISOString(),
    state: textOf(own, 'state'),
    layers,
    domainXml,
    disks: parseDomainDisks(domainXml),
  };
}

const parentXml = (parent: string | null): string => (parent === null ? '' : `  <parent>\n    <name>${escapeXml(parent)}</name>\n  </parent>\n`);

/** The same snapshot, after another one or after none. */
export const withParent = (xml: string, parent: string | null): string => xml.replace(PARENT, () => parentXml(parent));

/** The record of a snapshot taken inside the images of a VM that is off, for libvirt to keep: the one it would have made itself. */
export function insideRecordXml(snap: { name: string; description: string; parent: string | null; createdAt: Date; domainXml: string; targets: readonly string[]; others: readonly string[] }): string {
  const disk = (target: string, how: 'internal' | 'no') => `    <disk name='${escapeXml(target)}' snapshot='${how}'/>\n`;
  return `<domainsnapshot>
  <name>${escapeXml(snap.name)}</name>
${snap.description ? `  <description>${escapeXml(snap.description)}</description>\n` : ''}  <state>shutoff</state>
${parentXml(snap.parent)}  <creationTime>${Math.floor(snap.createdAt.getTime() / 1000)}</creationTime>
  <memory snapshot='no'/>
  <disks>
${snap.targets.map((target) => disk(target, 'internal')).join('')}${snap.others.map((target) => disk(target, 'no')).join('')}  </disks>
${snap.domainXml.trim()}
</domainsnapshot>
`;
}

/** Taken with the guest running: going back to it brings its memory back too. */
export const hasMemory = (snapshot: SnapshotRecord): boolean => /^(?:running|paused|blocked)$/.test(snapshot.state);
