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
