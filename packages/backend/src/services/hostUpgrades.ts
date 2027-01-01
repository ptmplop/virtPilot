// The two upgrades the dashboard starts: VirtPilot's own, and that of the host's packages.
//
// Each runs in a systemd unit of its own and never as a child of this service, which would put it in
// this service's sandbox and end it with this service. The first cost hosts their next boot: in
// here /lib/modules is empty, so a package that has the initramfs rebuilt had one built without a
// single driver, and a host whose root disk needs one stopped at "Gave up waiting for root file
// system device" (measured, before 2.18.0). The second would stop apt halfway: an upgraded library
// has whatever uses it restarted, nginx and this service included.
//
// So what one prints comes from the journal, for whoever asks and from its first line, and how it
// ended comes from systemd.

import { spawn } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { setTimeout as sleep } from 'timers/promises';
import { VERSION, config } from '../config.js';
import { APT_REPAIR, APT_UPGRADE, parseAptSimulation, type AptUpdates } from '../lib/aptUpgrade.js';
import { HttpError, failureOf } from '../lib/httpError.js';
import { byLine, terminalText } from '../lib/terminalText.js';
import { UNIT_PROPERTIES, parseUnitState, type UnitState } from '../lib/unitState.js';
import { getDb } from './db.js';
import * as logService from './logService.js';
import { runSafe, sudo, sudoSafe } from './safeExec.js';

export type Upgrade = 'virtpilot' | 'packages';

const APT_OPTIONS = [
  '-y',
  // Ubuntu's own nightly upgrade may be at work.
  '-o', 'DPkg::Lock::Timeout=300',
  // There is nobody to ask about a configuration file that was changed here: it stays as it is.
  '-o', 'Dpkg::Options::=--force-confdef', '-o', 'Dpkg::Options::=--force-confold',
];

// What comes before the upgrade itself. update.sh does the first and the last of these too.
const FIRST = [
  // Repairing a partition after a power cut can cost systemd its mount (measured on 24.04). A new
  // kernel would go into the folder underneath /boot then, where nothing that starts the host looks.
  'for dir in /boot /boot/efi; do if findmnt -n --fstab $dir >/dev/null && ! mountpoint -q $dir; then echo "$dir is not mounted. Mounting it first."; mount $dir || exit 1; fi; done',
  // A list out of date names files that are no longer there. One that can't be refreshed is still worth trying.
  'apt-get update',
  // apt does nothing at all until an upgrade that was cut short, by a power cut for one, has been
  // finished. It says so itself, once nobody else has dpkg locked.
  'if ! apt-get -qq -o DPkg::Lock::Timeout=300 check; then echo "An earlier upgrade was cut short. Finishing that first."; ' +
    `dpkg --force-confdef --force-confold --configure -a; apt-get ${[...APT_OPTIONS, ...APT_REPAIR].join(' ')}; fi`,
];

const UPGRADES: Record<Upgrade, { unit: string; log: logService.LogType; run: string[] }> = {
  virtpilot: {
    unit: 'virtpilot-update',
    log: 'system.virtpilot.upgrade',
    run: [`--property=WorkingDirectory=${config.repoDir}`, 'bash', `${config.repoDir}/update.sh`],
  },
  packages: {
    unit: 'virtpilot-apt',
    log: 'system.apt.upgrade',
    run: ['--setenv=DEBIAN_FRONTEND=noninteractive', '--setenv=LC_ALL=C.UTF-8', 'bash', '-c',
      [...FIRST, `exec apt-get ${[...APT_OPTIONS, ...APT_UPGRADE].join(' ')}`].join('; ')],
  },
};

// What the command itself prints, without what systemd and sudo have to say about it.
const itsJournal = (unit: string, since: number): string[] => ['-a', `_SYSTEMD_UNIT=${unit}.service`, '_TRANSPORT=stdout', `--since=@${since}`, '-o', 'cat', '--no-pager'];

/** A host that went down took the unit with it, and with that how it ended: to systemd it now never was. */
const cutShort = (since: number): boolean => since < Date.now() / 1000 - os.uptime();
const CUT_SHORT = 'The host was restarted before this had finished.\n';

const CHILD_ENV = { ...process.env, PATH: '/usr/sbin:/usr/bin:/sbin:/bin' };

async function unitState(unit: string): Promise<UnitState | null> {
  return parseUnitState(await runSafe('systemctl', ['show', '--timestamp=unix', '-p', UNIT_PROPERTIES, `${unit}.service`]) ?? '');
}

/** Starts one, unless it is running. Says since when it is, in seconds, which is where to follow it from. */
export async function startUpgrade(which: Upgrade): Promise<{ since: number; joined: boolean }> {
  const { unit, run } = UPGRADES[which];
  const now = await unitState(unit);
  if (now?.running && now.since) return { since: now.since, joined: true };
  // One that failed stays loaded, so that it can be asked how it ended, and its name with it.
  await sudoSafe('systemctl', ['reset-failed', `${unit}.service`]);
  const since = Math.floor(Date.now() / 1000);
  try {
    await sudo('systemd-run', [
      // It returns as soon as the command runs, so what asks after this finds it running or done.
      `--unit=${unit}`, '--property=Type=exec',
      '--property=StandardOutput=journal', '--property=StandardError=journal', ...run,
    ], { timeout: 10_000 });
  } catch (err) {
    // Asked for twice at the same moment, it is there for both.
    const there = await unitState(unit);
    if (there?.running && there.since) return { since: there.since, joined: true };
    throw err;
  }
  try {
    getDb().prepare('INSERT OR REPLACE INTO running_upgrades (which, since) VALUES (?, ?)').run(which, since);
  } catch (err) {
    // It runs all the same. All that is lost is its line in the log, if this service is restarted on the way.
    console.error('[upgrades] Could not note that one is running:', err instanceof Error ? err.message : err);
  }
  record(which, since);
  return { since, joined: false };
}

/** Hands on what it prints, from its first line, until it has ended, and then how: 0 is well. Returns how to stop. */
export function followUpgrade(which: Upgrade, since: number, onText: (text: string) => void, onEnd: (exitCode: number) => void): () => void {
  const { unit } = UPGRADES[which];
  const tail = spawn('journalctl', ['-f', '-n', 'all', ...itsJournal(unit, since)], { env: CHILD_ENV });
  for (const from of [tail.stdout, tail.stderr]) from.setEncoding('utf8').on('data', byLine(onText));
  tail.on('error', (err) => onText(`What it prints can't be shown: ${err.message}\n`));
  let over = false;
  const stop = () => {
    over = true;
    tail.kill();
  };
  void (async () => {
    const exitCode = cutShort(since) ? 1 : await untilEnded(unit, () => over);
    // The journal can be a moment behind.
    await sleep(1_000);
    if (over) return;
    stop();
    if (cutShort(since)) onText(`\n${CUT_SHORT}`);
    onEnd(exitCode);
  })();
  return stop;
}

const SILENCE_MS = 2 * 60_000;

async function untilEnded(unit: string, givenUp = () => false): Promise<number> {
  for (let heard = Date.now(); ;) {
    const state = await unitState(unit);
    if (state) heard = Date.now();
    if (state && !state.running) return state.exitCode;
    if (givenUp() || Date.now() - heard > SILENCE_MS) return 1;
    await sleep(2_000);
  }
}

/** Has the log say how it ended: once, whoever is watching, and by the next start of this service if it was restarted on the way. */
async function keepRecord(which: Upgrade, since: number): Promise<void> {
  const { unit, log } = UPGRADES[which];
  const wentDown = cutShort(since);
  const exitCode = wentDown ? 1 : await untilEnded(unit);
  const said = await runSafe('journalctl', ['-n', '3000', ...itsJournal(unit, since)], { timeout: 20_000 });
  await logService.appendLog({
    type: log,
    subject: 'host',
    status: exitCode === 0 ? 'success' : 'error',
    output: `${terminalText(said ?? '').slice(-50_000)}${wentDown ? `\n${CUT_SHORT}` : ''}`,
    durationMs: wentDown ? undefined : Date.now() - since * 1000,
  });
  getDb().prepare('DELETE FROM running_upgrades WHERE which = ? AND since = ?').run(which, since);
}

const record = (which: Upgrade, since: number): void => {
  keepRecord(which, since).catch((err: unknown) => console.error('[upgrades] Could not log how one ended:', err instanceof Error ? err.message : err));
};

/** At start: takes up again what was running when this service was stopped. */
export function resumeUpgradeRecords(): void {
  try {
    const rows = getDb().prepare('SELECT which, since FROM running_upgrades').all() as Array<{ which: Upgrade; since: number }>;
    for (const { which, since } of rows) record(which, since);
  } catch (err) {
    // A database that can't be read must not keep firewalls and backups from being seen to, which come after this.
    console.error('[upgrades] Could not look for one that was running:', err instanceof Error ? err.message : err);
  }
}

/**
 * Whether some of what this version sets up on the host is missing. update.sh and install.sh write
 * down which version they have finished. A failed upgrade doesn't get that far, and neither does one
 * from before 2.8.0, when update.sh ran to its end itself instead of handing over to the one it fetched.
 */
export async function upgradeUnfinished(): Promise<boolean> {
  if (process.env.NODE_ENV !== 'production') return false;
  const finished = await fs.readFile(path.join(config.repoDir, '.installed-version'), 'utf8').catch(() => '');
  return finished.trim() !== VERSION && !(await unitState(UPGRADES.virtpilot.unit))?.running;
}

/**
 * At start, says so in the log. The rest can wait until somebody has it finished, but not a boot
 * image without drivers: the host wouldn't come back from its next restart.
 */
export async function noteUnfinishedUpgrade(): Promise<void> {
  await untilEnded(UPGRADES.virtpilot.unit);
  if (!await upgradeUnfinished()) return;
  const script = `${config.repoDir}/update.sh`;
  const said = await sudo('systemd-run', ['--quiet', '--wait', '--pipe', '--collect', 'bash', script, '--boot-image'], { timeout: 20 * 60_000 })
    .catch((err: unknown) => `Could not check whether this host's boot image has its drivers: ${failureOf(err).error}`);
  await logService.appendLog({
    type: UPGRADES.virtpilot.log,
    subject: 'host',
    status: 'error',
    output: `The upgrade to ${VERSION} isn't finished: some of what it sets up on this host is missing. "Finish upgrade" on the dashboard sees to it, and so does this:\n\nsudo bash ${script}\n${said && `\n${terminalText(said)}`}`,
  });
}

// ─── What there is to upgrade ────────────────────────────────────────────────

// All that the answer hangs on. Working it out takes apt a second or two, and an open dashboard asks every minute.
const APT_FILES = ['/var/lib/dpkg/status', '/var/lib/dpkg/updates', '/var/lib/apt/lists', '/var/lib/apt/extended_states', '/etc/apt', '/etc/apt/preferences.d', '/etc/apt/sources.list.d', '/etc/apt/apt.conf.d'];
const APT_MAX_AGE_MS = 60 * 60_000;
let updates: { of: string; at: number; found: AptUpdates } | null = null;

const simulate = async (what: readonly string[]) => parseAptSimulation(await runSafe('apt-get', ['-s', ...what], { timeout: 25_000 }) ?? '');

/** Whether dpkg is installing something, for whoever started it, going by the kernel's list of locks. */
async function dpkgAtWork(): Promise<boolean> {
  const inode = await fs.stat('/var/lib/dpkg/lock-frontend').then((s) => s.ino, () => null);
  return inode !== null && (await fs.readFile('/proc/locks', 'utf8').catch(() => '')).includes(`:${inode} `);
}

/** What "Upgrade all" would do now, and whether the host has yet to restart for what came before. */
export async function hostUpdates(): Promise<AptUpdates & { atWork: boolean; restartNeeded: boolean }> {
  const of = (await Promise.all(APT_FILES.map((file) => fs.stat(file).then((s) => s.mtimeMs, () => 0)))).join();
  if (updates?.of !== of || Date.now() - updates.at > APT_MAX_AGE_MS) {
    let found = await simulate(APT_UPGRADE);
    if (!found) {
      const repair = await simulate(APT_REPAIR);
      if (repair) found = { packages: [], heldBack: 0, unfinished: Math.max(1, repair.unfinished) };
    }
    // Not an empty list: the dashboard would call the host up to date.
    if (!found) throw new HttpError(503, 'apt gave no answer on this host.');
    updates = { of, at: Date.now(), found };
  }
  return { ...updates.found, atWork: await dpkgAtWork(), restartNeeded: await fs.access('/run/reboot-required').then(() => true, () => false) };
}
