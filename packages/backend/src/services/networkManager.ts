// Has NetworkManager leave alone what is VirtPilot's. Why, and what the file says, is in lib/networkManager.ts.

import fs from 'fs/promises';
import { NETWORK_MANAGER_FILE, networkManagerFile } from '../lib/networkManager.js';
import { asRoot } from './safeExec.js';
import type { Network } from './networkService.js';

// It takes a card down as it lets go of it, so that is waited for: what is done to the card before would be undone.
const TELL = `umask 022
printf "%s" "$2" > "$1.new" && mv -f "$1.new" "$1" || exit 1
systemctl --quiet is-active NetworkManager || exit 0
nmcli general reload conf || exit 1
[ -n "$3" ] || exit 0
for i in $(seq 50); do
  case "$(nmcli -g GENERAL.STATE device show "$3")" in "10 "*) exit 0 ;; esac
  sleep 0.1
done`;

/** What it was last told. If that failed, or changed nothing, it is told again now and then, and not every 30 seconds. */
let last = { file: '', at: 0, done: true };
const AGAIN_MS = 10 * 60_000;

/** Whether it has been running since the host started. */
export function hasNetworkManager(): Promise<boolean> {
  return fs.access('/run/NetworkManager').then(() => true, () => false);
}

/** Reads one file while nothing changes, and does nothing where there is no NetworkManager. `nic` goes on its bridge next. */
export async function leaveToVirtPilot(networks: readonly Network[], nic?: string): Promise<void> {
  if (!(await hasNetworkManager())) return;
  const wanted = networkManagerFile(networks);
  const toldBefore = last.file === wanted;
  if (toldBefore && Date.now() - last.at < AGAIN_MS) return;
  const there = wanted === (await fs.readFile(NETWORK_MANAGER_FILE, 'utf8').catch(() => ''));
  if (there && !nic && (!toldBefore || last.done)) return;
  last = { file: wanted, at: Date.now(), done: false };
  await asRoot('sh', ['-c', TELL, 'sh', NETWORK_MANAGER_FILE, wanted, nic ?? '']);
  last.done = true;
}
