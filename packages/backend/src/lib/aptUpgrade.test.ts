import { describe, expect, it } from 'vitest';
import { parseAptSimulation } from './aptUpgrade.js';

// apt 2.8.3 on Ubuntu 24.04, `apt-get -s --with-new-pkgs upgrade` as an unprivileged user, shortened.
const SAID = `NOTE: This is only a simulation!
      apt-get needs root privileges for real execution.
Reading package lists...
Building dependency tree...
Reading state information...
Calculating upgrade...
The following upgrades have been deferred due to phasing:
  fwupd
The following NEW packages will be installed:
  linux-image-6.8.0-163-generic
The following packages will be upgraded:
  libc6 libperl5.38t64 linux-image-virtual linux-tools-common
4 upgraded, 1 newly installed, 0 to remove and 1 not upgraded.
Inst libc6 [2.39-0ubuntu8.13] (2.39-0ubuntu8.14 Ubuntu:24.04/noble-updates, Ubuntu:24.04/noble-security [amd64]) [libc6-dev:amd64 locales:amd64 ]
Conf libc6 (2.39-0ubuntu8.14 Ubuntu:24.04/noble-updates, Ubuntu:24.04/noble-security [amd64]) [libc6-dev:amd64 locales:amd64 ]
Inst libperl5.38t64 [5.38.2-3.2ubuntu0.7] (5.38.2-3.2ubuntu0.9 Ubuntu:24.04/noble-updates, Ubuntu:24.04/noble-security [amd64]) [perl:amd64 ]
Inst linux-image-6.8.0-163-generic (6.8.0-163.163 Ubuntu:24.04/noble-updates [amd64])
Inst linux-image-virtual [6.8.0-155.155] (6.8.0-163.163 Ubuntu:24.04/noble-updates [amd64]) []
Inst linux-tools-common [6.8.0-155.155] (6.8.0-163.163 Ubuntu:24.04/noble-updates [all])
Conf linux-tools-common (6.8.0-163.163 Ubuntu:24.04/noble-updates [all])
`;

describe('parseAptSimulation', () => {
  it('names what is brought up to date, once each, and leaves out what comes new with it', () => {
    expect(parseAptSimulation(SAID)?.packages).toEqual([
      { name: 'libc6', currentVersion: '2.39-0ubuntu8.13', version: '2.39-0ubuntu8.14', arch: 'amd64' },
      { name: 'libperl5.38t64', currentVersion: '5.38.2-3.2ubuntu0.7', version: '5.38.2-3.2ubuntu0.9', arch: 'amd64' },
      { name: 'linux-image-virtual', currentVersion: '6.8.0-155.155', version: '6.8.0-163.163', arch: 'amd64' },
      { name: 'linux-tools-common', currentVersion: '6.8.0-155.155', version: '6.8.0-163.163', arch: 'all' },
    ]);
  });

  it('counts what apt leaves as it is', () => {
    expect(parseAptSimulation(SAID)?.heldBack).toBe(1);
  });

  it('knows an up to date host', () => {
    expect(parseAptSimulation('Calculating upgrade...\n0 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.\n')).toEqual({ packages: [], heldBack: 0, unfinished: 0 });
  });

  it('knows one whose upgrade was cut short, which has nothing newer to get either', () => {
    expect(parseAptSimulation('Calculating upgrade...\n0 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.\n55 not fully installed or removed.\nConf cryptsetup-bin (2:2.7.0-1ubuntu4.3 Ubuntu:24.04/noble-updates [amd64])\n'))
      .toEqual({ packages: [], heldBack: 0, unfinished: 55 });
  });

  it('does not take anything else for an up to date host', () => {
    expect(parseAptSimulation('')).toBeNull();
    expect(parseAptSimulation('E: Unmet dependencies. Try \'apt --fix-broken install\' with no packages.\n')).toBeNull();
  });
});
