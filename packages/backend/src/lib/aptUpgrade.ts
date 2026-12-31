// What `apt-get -s upgrade` says it would do. Asked of apt itself, and not of `apt list
// --upgradable`: that names packages apt then leaves alone, on hold, held back or not yet due under
// Ubuntu's phased updates, and the dashboard offered them for ever.

export interface AptPackage { name: string; version: string; arch: string; currentVersion: string }

export interface AptUpdates {
  packages: AptPackage[];
  /** Those with a newer version that apt leaves as they are for now. */
  heldBack: number;
  /** Those an upgrade that was cut short left half installed. */
  unfinished: number;
}

/** Asks for the same as the upgrade itself does, or the two would differ. A newer kernel comes in packages of its own. */
export const APT_UPGRADE = ['--with-new-pkgs', 'upgrade'] as const;

/**
 * What apt can do instead while packages lack what they depend on, as they can after it was cut
 * short in the middle of unpacking. It then refuses everything else.
 */
export const APT_REPAIR = ['--fix-broken', 'install'] as const;

/** Null if this isn't what apt prints at the end of a simulation. */
export function parseAptSimulation(out: string): AptUpdates | null {
  const total = out.match(/^\d+ upgraded, \d+ newly installed, \d+ to remove and (\d+) not upgraded\.$/m);
  if (!total) return null;
  const packages: AptPackage[] = [];
  // Inst libc6 [2.39-0ubuntu8.13] (2.39-0ubuntu8.14 Ubuntu:24.04/noble-updates [amd64]) [libc6-dev:amd64 ]
  // One that is new has no version in square brackets in front.
  for (const m of out.matchAll(/^Inst (\S+) \[([^\]]+)\] \((\S+) .*?\[([\w-]+)\]\)/gm)) {
    packages.push({ name: m[1], currentVersion: m[2], version: m[3], arch: m[4] });
  }
  return { packages, heldBack: Number(total[1]), unfinished: Number(out.match(/^(\d+) not fully installed or removed\.$/m)?.[1] ?? 0) };
}
