// VMs set to start with the host whose storage was slower than the host. libvirt tries each of them
// once, as it starts itself, and one whose disk isn't there yet then stays off: after a power cut a
// NAS can easily take longer than this host, and its VMs would wait for somebody to notice.

import os from 'os';
import { setTimeout as sleep } from 'timers/promises';
import { failureForLog, failureOf, StorageAway } from '../lib/httpError.js';
import { isStillLeftOff, wasLeftOff } from '../lib/lateStart.js';
import { listDomains } from './domain.js';
import * as logService from './logService.js';
import { virshBatch } from './safeExec.js';
import { formatTrace, type TraceEntry } from './traceService.js';
import { assertDisksReady } from './vmDisks.js';
import { heldBecause } from './vmHold.js';
import { startDomain } from './vmService.js';

// Later than this, a VM that failed to start is one that somebody tried to start.
const JUST_BOOTED_S = 15 * 60;
const LOOK_EVERY_MS = 15_000;

interface LeftOff { id: string; name: string }

async function thoseOf<T extends LeftOff>(vms: readonly T[], which: typeof wasLeftOff): Promise<T[]> {
  if (vms.length === 0) return [];
  const answers = await virshBatch(vms.flatMap((vm) => [['dominfo', vm.id], ['domstate', vm.id, '--reason']]));
  return vms.filter((_, i) => which(answers[2 * i], answers[2 * i + 1]));
}

function log(vm: LeftOff, status: 'success' | 'error', output: string, durationMs?: number): void {
  void logService.appendLog({ type: 'vm.autostart.late', subject: vm.name, subjectUuid: vm.id, status, output, durationMs });
}

const told = new Set<string>();

/** Whether there is anything left to wait for. Started or refused for another reason than its storage, there isn't. */
async function tryStart(vm: LeftOff): Promise<boolean> {
  if (heldBecause(vm.id, 'start')) return true;
  const waits = (err: unknown): true => {
    if (!told.has(vm.id)) {
      told.add(vm.id);
      log(vm, 'error', `It could not start with this host. ${failureOf(err).error}\n\nVirtPilot starts it as soon as that is put right.`);
    }
    return true;
  };
  try {
    await assertDisksReady(vm.id);
  } catch (err) {
    return waits(err);
  }
  const trace: TraceEntry[] = [];
  const since = Date.now();
  try {
    await startDomain(vm.id, trace);
    log(vm, 'success', `${told.has(vm.id) ? 'Its storage was not there yet when this host started, and is now.' : 'It did not start with this host, and has been started now.'}\n\n${formatTrace(trace)}`, Date.now() - since);
  } catch (err) {
    if (err instanceof StorageAway) return waits(err);
    log(vm, 'error', `It could not start with this host. ${failureForLog(err)}`, Date.now() - since);
  }
  return false;
}

/** To be called once libvirt answers, as by then it has tried all of them. Goes on for as long as any of them waits. */
export async function startLateVms(): Promise<void> {
  if (os.uptime() - process.uptime() > JUST_BOOTED_S) return;
  let waiting: LeftOff[] = await thoseOf(await listDomains(), wasLeftOff);
  while (waiting.length > 0) {
    // One after the other, as libvirt does it.
    const still: LeftOff[] = [];
    for (const vm of waiting) {
      if (await tryStart(vm)) still.push(vm);
    }
    if (still.length === 0) return;
    await sleep(LOOK_EVERY_MS);
    // Without an answer they all still wait.
    waiting = await thoseOf(still, isStillLeftOff).catch(() => still);
  }
}
