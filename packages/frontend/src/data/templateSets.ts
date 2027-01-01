// Starter template set surfaced on the Templates page when no templates exist.
// Edit this list to change which images the "Download starter set" card pulls.
// `logo` slugs come from src/lib/osLogos.ts (e.g. ubuntu, debian, almalinux).
//
// All URLs were validated (HEAD 200) before being added. The bulk-download flow
// skips entries whose URL no longer responds with HTTP 200 at run time, so a
// dead link removed from a mirror won't abort the rest of the set.
//
// An image goes from the list before its distribution stops making security updates
// for it; nothing else shows that, as links and guests go on working (before 2.18.4
// two of them were past it, one for eight months). Until: Rocky and AlmaLinux 9 May
// 2032, Ubuntu 26.04 May 2031 and 24.04 May 2029, Debian 13 June 2030, openSUSE Leap
// 16.1 and Alpine 3.25 November 2028, Fedora 44 June 2027. Arch has no versions.
// QA.md 3.5 has the check, which boots each with every firmware it can have.

import { OS_LOGOS } from '@/lib/osLogos';

export interface TemplateSetItem {
  url: string;
  filename: string;
  name: string;
  logo: string;
}

export interface TemplateSet {
  name: string;
  description: string;
  logo: string;
  templates: TemplateSetItem[];
}

export const TEMPLATE_SET: TemplateSet = {
  name: 'Essential cloud images',
  description: 'A starter pack of common amd64 Linux cloud images with cloud-init support.',
  logo: 'linux',
  templates: [
    {
      url: 'https://download.rockylinux.org/pub/rocky/9/images/x86_64/Rocky-9-GenericCloud.latest.x86_64.qcow2',
      filename: 'rocky-9.qcow2',
      name: 'Rocky Linux 9',
      logo: 'rockylinux',
    },
    {
      url: 'https://repo.almalinux.org/almalinux/9/cloud/x86_64/images/AlmaLinux-9-GenericCloud-latest.x86_64.qcow2',
      filename: 'almalinux-9.qcow2',
      name: 'AlmaLinux 9',
      logo: 'almalinux',
    },
    {
      url: 'https://cloud-images.ubuntu.com/releases/26.04/release/ubuntu-26.04-server-cloudimg-amd64.img',
      filename: 'ubuntu-26.04.img',
      name: 'Ubuntu 26.04 LTS Resolute',
      logo: 'ubuntu',
    },
    {
      url: 'https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-amd64.img',
      filename: 'ubuntu-24.04.img',
      name: 'Ubuntu 24.04 LTS Noble',
      logo: 'ubuntu',
    },
    {
      url: 'https://cloud.debian.org/images/cloud/trixie/latest/debian-13-genericcloud-amd64.qcow2',
      filename: 'debian-13.qcow2',
      name: 'Debian 13 Trixie',
      logo: 'debian',
    },
    {
      url: 'https://download.opensuse.org/distribution/leap/16.1/appliances/Leap-16.1-Minimal-VM.x86_64-Cloud.qcow2',
      filename: 'opensuse-leap-16.1.qcow2',
      name: 'openSUSE Leap 16.1',
      logo: 'opensuse',
    },
    {
      // Pinned to a direct mirror because Fedora's `download.fedoraproject.org`
      // redirector geo-routes US clients to `ftp-chi.osuosl.org` →
      // `ftp2.osuosl.org`, which doesn't carry Fedora at all (their Fedora
      // mirror moved to `fedora.osuosl.org`). The redirector is sticky per
      // client IP, so retries don't help. gemmei.ftp.acc.umu.se is a stable
      // long-running academic mirror at Umeå University.
      url: 'https://gemmei.ftp.acc.umu.se/mirror/fedora/linux/releases/44/Cloud/x86_64/images/Fedora-Cloud-Base-Generic-44-1.7.x86_64.qcow2',
      filename: 'fedora-44.qcow2',
      name: 'Fedora 44 Cloud',
      logo: 'fedora',
    },
    {
      // One image for UEFI and BIOS since 3.24.2 (Limine). Before that there is one for each,
      // named `nocloud_...-uefi-cloudinit` and `-bios-cloudinit`, and only the first boots
      // with UEFI, which is what a new VM has unless BIOS is chosen.
      url: 'https://dl-cdn.alpinelinux.org/alpine/v3.25/releases/cloud/alpine-3.25.1-x86_64-cloudinit-r0.qcow2',
      filename: 'alpine-3.25.qcow2',
      name: 'Alpine Linux 3.25',
      logo: 'alpinelinux',
    },
    {
      url: 'https://geo.mirror.pkgbuild.com/images/latest/Arch-Linux-x86_64-cloudimg.qcow2',
      filename: 'arch-latest.qcow2',
      name: 'Arch Linux (rolling)',
      logo: 'archlinux',
    },
  ],
};

// Best-effort OS-logo slug for an image filename (a VM's source template, a template
// or an ISO). Tries the bundled template set first (exact match), then a substring
// match against known OS slugs, then codenames and short names, and only then the
// generic Linux mark — so "alpine-linux-3.20" is Alpine, not Tux. Returns undefined
// when nothing matches, so callers fall back to a generic icon.
export function osSlugFromImage(filename?: string): string | undefined {
  if (!filename) return undefined;
  const f = filename.toLowerCase();

  for (const item of TEMPLATE_SET.templates) {
    if (item.filename.toLowerCase() === f) return item.logo;
  }

  // Longest slugs first so e.g. 'archlinux' wins over a hypothetical 'arch'.
  const slugs = OS_LOGOS.map((l) => l.slug).filter((s) => s !== 'linux').sort((a, b) => b.length - a.length);
  for (const slug of slugs) {
    if (f.includes(slug)) return slug;
  }

  // Distro codenames / short names that differ from their logo slug. A short name
  // must stand alone ("win" in "virtio-win", not in "darwin").
  const word = (w: string) => new RegExp(`(^|[^a-z])${w}([^a-z]|$)`).test(f);
  if (/(noble|jammy|focal|ubuntu)/.test(f)) return 'ubuntu';
  if (/(trixie|bookworm|bullseye|debian)/.test(f)) return 'debian';
  if (/rocky/.test(f)) return 'rockylinux';
  if (/alma/.test(f)) return 'almalinux';
  if (/alpine/.test(f)) return 'alpinelinux';
  if (/kali/.test(f)) return 'kalilinux';
  if (word('arch')) return 'archlinux';
  if (word('rhel')) return 'redhat';
  if (word('mint')) return 'linuxmint';
  if (word('win') || /windows|win1[01]|win20\d\d/.test(f)) return 'windows';
  if (f.includes('linux')) return 'linux';
  return undefined;
}
