// Changes to a libvirt definition, made as text so that whatever isn't being
// changed stays exactly as libvirt wrote it.

import { randomUUID } from 'crypto';
import { parseDomainDisks, unescapeXml, type DomainDisk } from './domainDisks.js';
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

/** Has a VM's UEFI variables in this file. libvirt takes two forms, and one for a device or a server has a `type` that a file's path doesn't go with. */
export const withNvramAt = (xml: string, file: string): string => xml.replace(/<nvram\b([^>]*)(?<!\/)>[\s\S]*?<\/nvram>/, (_all, about: string) =>
  `<nvram${about.replace(/\s+type=(['"]).*?\1/, '')}>${escapeXml(file)}</nvram>`);

/** Which place a drive has on SATA, with six to a controller. Without an address it is the one its name says: `sdc` is third. */
function placeOnSata({ target, xml }: DomainDisk): number {
  const address = xml.match(/<address\b[^>]*\btype=['"]drive['"][^>]*>/)?.[0];
  const part = (name: string) => Number(address?.match(new RegExp(`\\b${name}=['"](\\d+)`))?.[1] ?? 0);
  if (address) return part('controller') * 6 + part('unit');
  return [...target.replace(/^(?:[fhsv]d|xvd)/, '')].reduce((place, letter) => (place + 1) * 26 + letter.charCodeAt(0) - 97, -1);
}

/** Takes the disc out of these CD drives. One on USB is on SATA then, as QEMU doesn't start with an empty one there. */
function emptyDrives(xml: string, which: (drive: DomainDisk) => boolean): string {
  const taken = parseDomainDisks(xml).filter((disk) => disk.bus === 'sata').map(placeOnSata);
  return editDisks(xml, (block, disk) => {
    if (disk.device !== 'cdrom' || !which(disk)) return block;
    const empty = stripBackingStores(block).replace(/[ \t]*<source\b(?:[^>]*\/>|[^>]*>[\s\S]*?<\/source>)\n?/, '');
    if (disk.bus !== 'usb') return empty;
    let place = placeOnSata(disk);
    if (taken.includes(place)) place = 0;
    while (taken.includes(place)) place++;
    taken.push(place);
    return empty.replace(/[ \t]*<address\b[^>]*\/>\n?/, '').replace(/([ \t]*)<target\b[^>]*>/, (tag, indent: string) =>
      `${tag.replace(/(\bbus=['"])usb/, '$1sata').replace(/\s+removable=['"][^'"]*['"]/, '')}\n${indent}<address type="drive" controller="${Math.floor(place / 6)}" bus="0" target="0" unit="${place % 6}"/>`);
  });
}

/** Empties every CD drive with one of these discs in it. The drives stay. */
export const withoutDiscs = (xml: string, discs: readonly string[]): string => emptyDrives(xml, (drive) => discs.includes(drive.source));

/** Empties this CD drive. */
export const withEmptyDrive = (xml: string, target: string): string => emptyDrives(xml, (drive) => drive.target === target);

/** Moves the CD drives on USB that are empty to where QEMU takes them. Something can be left of the source: virt-manager leaves its `startupPolicy`. */
export const withNoneEmptyOnUsb = (xml: string): string =>
  emptyDrives(xml, (drive) => drive.bus === 'usb' && !drive.source && !/<source\b[^>]*\b(?:protocol|dir|type)=/.test(drive.xml));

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

const SOURCE = /[ \t]*<source\b(?:[^>]*\/>|[^>]*>[\s\S]*?<\/source>)\n?/g;
const valueOf = (tag: string, name: string): string => unescapeXml(tag.match(new RegExp(`\\b${name}=(['"])(.*?)\\1`))?.[2] ?? '');

export interface Unclaimed {
  xml: string;
  /** What it lost that somebody may miss: names of tap devices, and what a serial port listened on or was written to. */
  taps: string[];
  ports: string[];
  /** All that only one VM can have of what the definition asks for, in a form to compare. */
  claims: string[];
}

/**
 * A copy's definition without what only one VM on a host can have and, by `taken`, one there does: a tap device by a
 * name of its own, ports and sockets to listen on, files to write to, a number on vsock. libvirt picks others where it
 * can, and a serial port for which it can't is a plain one. Its guest is told that it is on another machine.
 */
export function withoutClaims(definition: string, uuid: string, taken: (claim: string) => boolean = () => true): Unclaimed {
  const taps = new Set<string>();
  const ports = new Set<string>();
  const claims = new Set<string>();
  const isTaken = (claim: string): boolean => {
    claims.add(claim);
    return taken(claim);
  };
  let xml = definition.replace(/<interface\b[^>]*>[\s\S]*?<\/interface>/g, (nic) => nic.replace(/[ \t]*<target\b[^>]*\bdev=[^>]*\/>\n?/, (tag) => {
    // One that somebody makes for it beforehand is all it can use.
    if (valueOf(tag, 'managed') === 'no') return tag;
    const name = valueOf(tag, 'dev');
    // One of libvirt's own, made at the last start of a VM that was running.
    if (/^(?:vnet|macvtap|macvlan)\d+$/.test(name)) return '';
    if (!isTaken(`tap ${name}`)) return tag;
    taps.add(name);
    return '';
  }));

  xml = xml.replace(/<(serial|parallel|console|channel)\b[^>]*>[\s\S]*?<\/\1>/g, (device, kind: string) => {
    const quiet = device.replace(/[ \t]*<log\b[^>]*\/>\n?/, (log) => {
      const file = valueOf(log, 'file');
      if (!isTaken(file)) return log;
      ports.add(file);
      return '';
    });
    if (/^<\w+\b[^>]*\btype=['"]pty/.test(quiet)) return quiet;
    // One that calls out can do so beside its source, and a pty is made at every start.
    const own = (quiet.match(SOURCE) ?? []).filter((source) => /\b(?:path|service)=/.test(source) && valueOf(source, 'mode') !== 'connect');
    if (!own.map((source) => isTaken(valueOf(source, 'path') || `port ${valueOf(source, 'service')}`)).some(Boolean)) return quiet;
    const open = (type: string) => quiet.replace(/\btype=(['"]).*?\1/, `type='${type}'`).replace(SOURCE, '').replace(/[ \t]*<protocol\b[^>]*\/>\n?/, '');
    // libvirt makes a socket for a channel that doesn't say which.
    if (kind === 'channel') return /<target\b[^>]*\btype=['"]virtio/.test(quiet) ? open('unix') : quiet;
    for (const source of own) ports.add(valueOf(source, 'path') || `${valueOf(source, 'host')}:${valueOf(source, 'service')}`);
    return open('pty');
  });

  const withoutSocket = (tag: string) => tag.replace(/\s+socket=(['"])(.*?)\1/, (socket, _quote: string, file: string) => (isTaken(unescapeXml(file)) ? '' : socket));
  xml = xml
    .replace(/<graphics\b[^>]*>/g, (tag) => {
      const any = withoutSocket(tag.replace(/\bport=['"][^'"]*['"]/, 'port="-1"').replace(/\bwebsocket=['"](\d+)['"]/, (port, number: string) => (isTaken(`port ${number}`) ? 'websocket="-1"' : port)));
      return /\bautoport=/.test(any) ? any.replace(/\bautoport=['"][^'"]*['"]/, 'autoport="yes"') : any.replace(/^<graphics\b/, '<graphics autoport="yes"');
    })
    .replace(/<listen\b[^>]*\btype=['"]socket['"][^>]*>/g, withoutSocket)
    .replace(/(<vsock\b[^>]*>\s*)(<cid\b[^>]*\/>)/, (both, vsock: string, cid: string) => (valueOf(cid, 'auto') === 'yes' || isTaken(`vsock ${valueOf(cid, 'address')}`) ? `${vsock}<cid auto="yes"/>` : both))
    .replace(/(<entry name=['"]uuid['"]>)[^<]*/, `$1${uuid}`)
    // By this Windows knows that it has been copied, which a domain controller has to.
    .replace(/(<genid>)[^<]*/, `$1${randomUUID()}`)
    // virt-manager shows it in place of the name.
    .replace(/^ {2}<title>[\s\S]*?<\/title>\n/m, (title) => (isTaken(title.trim()) ? '' : title));
  return { xml, taps: [...taps], ports: [...ports], claims: [...claims] };
}

const BOOT_NETWORK = 'io.systemd.credential.binary:network.network.zzzz-virtpilot=';
const BOOT_NETWORK_FILE = `# From VirtPilot: what dracut has here by itself, but for Host and KeepConfiguration.
[Match]
Host=!localhost
KernelCommandLine=root=LABEL=cloudimg-rootfs
Kind=!*
Type=!loopback

[Network]
DHCP=yes
KeepConfiguration=no

[DHCPv4]
ClientIdentifier=mac
RequestOptions=17

[DHCPv6]
RequestOptions=59 60
`;

/**
 * Keeps the boot image of an Ubuntu cloud image from asking for an address. Since 25.10 it asks for one on every NIC
 * and hands it on to the system it starts, where cloud-init then can't give the NIC its name: with a DHCP server that
 * answers at once, as many on a LAN do, most new guests were there after one to three minutes, and half of them without
 * the fixed address they were given (measured on 26.04). systemd takes a file like this from the VM's OEM strings, and
 * dracut has none of its own then. So it has to do all that one does, which goes on in the running guest: a NIC that
 * nothing there is set up for has its address from it, one added later for instance, or a copy's where cloud-init is
 * off. The boot image that comes with it has no name and calls itself localhost, so there the file doesn't count. One
 * made in the guest, as after a kernel update, has the guest's name, and lets go of its address as it ends. That alone
 * didn't do: systemd up to 259.9 leaves one there that came in its last few milliseconds (measured, and one new VM in
 * some hundred had it happen). Nor do two other ways: to give each NIC its name here, as udev can't swap two of them,
 * and to have these NICs left alone, as that takes the others their address (both measured). It is for these images
 * alone, by what is on their kernel's command line, as others may have nothing else that sets up their network.
 */
export function withNoBootAddress(xml: string): string {
  const mode = xml.match(/<smbios mode=['"](\w+)/)?.[1];
  const held = /<sysinfo type=['"]smbios['"]/.test(xml);
  // A copy has its source's. With the host's own tables, or some that somebody wrote and isn't using, it stays as it is.
  if (xml.includes(BOOT_NETWORK) || (mode ? mode !== 'sysinfo' : held)) return xml;
  const entry = `      <entry>${BOOT_NETWORK}${Buffer.from(BOOT_NETWORK_FILE).toString('base64')}</entry>\n`;
  if (/<oemStrings>/.test(xml)) return xml.replace(/[ \t]*<\/oemStrings>/, (end) => entry + end);
  const strings = `    <oemStrings>\n${entry}    </oemStrings>\n`;
  if (held) return xml.replace(/(<sysinfo type=['"]smbios['"]>[\s\S]*?)([ \t]*<\/sysinfo>)/, (_all, before: string, end: string) => before + strings + end);
  // The VM's own, which begins with its <type>, as what somebody keeps in <metadata> can be an <os> too.
  return xml.replace(/([ \t]*<os\b[^>]*>\s*<type\b[\s\S]*?)([ \t]*<\/os>)/, (_all, os: string, end: string) =>
    `  <sysinfo type="smbios">\n${strings}  </sysinfo>\n${os}    <smbios mode="sysinfo"/>\n${end}`);
}
