// The QEMU guest agent, where a guest has one: whether it answers, and keeping
// the guest's file systems quiet for the moment a copy of its disks starts.

import { virsh } from './domain.js';

const ask = (vmUuid: string, command: string, seconds: number): Promise<string> =>
  virsh(['qemu-agent-command', vmUuid, `{"execute":"${command}"}`, '--timeout', String(seconds)], undefined, (seconds + 5) * 1000);

/**
 * Whether anything in the guest may listen. libvirt has that in a running VM's definition, and asking where nothing
 * does takes a process only to be told so, which the list of VMs did for each of them every five seconds.
 */
export function agentMayListen(xml: string): boolean {
  const channel = xml.match(/<target\b[^>]*\bname=(['"])org\.qemu\.guest_agent\.0\1[^>]*>/)?.[0];
  return !!channel && !/\bstate=['"]disconnected['"]/.test(channel);
}

export async function agentAnswers(vmUuid: string): Promise<boolean> {
  return ask(vmUuid, 'guest-ping', 3).then(() => true, () => false);
}

/** A copy that takes longer than this to start gets a guest that is writing again, and is no worse than one without an agent. */
const LONGEST_QUIET = 30_000;

const wait = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms).unref(); });

/**
 * Lets a guest write again. Asked until it answers: a freeze it was slow over is still carried out
 * after libvirt has given up on it, and nothing else would ever undo it.
 */
async function thaw(vmUuid: string): Promise<void> {
  const once = () => ask(vmUuid, 'guest-fsfreeze-thaw', 5).then(() => true, (err: unknown) =>
    // Nothing left to thaw.
    /domain is not running|failed to get domain/i.test(String((err as { stderr?: unknown })?.stderr ?? '')));
  if (await once()) return;
  void (async () => {
    for (let i = 0; i < 60; i++) {
      await wait(5_000);
      if (await once()) return;
    }
    console.warn(`[agent] ${vmUuid} was asked to stop writing to its disks, and has not said that it is writing again.`);
  })();
}

/**
 * Does something with the guest's file systems flushed and at rest, if it has an agent that can do
 * that, and says whether they were. `work` is only ever the start of a copy: everything in the
 * guest that writes stands still meanwhile.
 */
export async function whileQuiet<T>(vmUuid: string, work: () => Promise<T>): Promise<{ result: T; quiet: boolean }> {
  let quiet = false;
  if (await agentAnswers(vmUuid)) {
    quiet = await ask(vmUuid, 'guest-fsfreeze-freeze', 10).then(() => true, () => false);
    if (!quiet) await thaw(vmUuid);
  }
  const late = quiet ? setTimeout(() => {
    quiet = false;
    void thaw(vmUuid);
  }, LONGEST_QUIET) : undefined;
  try {
    const result = await work();
    return { result, quiet };
  } finally {
    clearTimeout(late);
    if (quiet) await thaw(vmUuid);
  }
}

/** For a guest that came back with the memory of an older VirtPilot's snapshot, which froze it first. */
export const thawIfFrozen = async (vmUuid: string): Promise<void> => {
  if (await agentAnswers(vmUuid)) await thaw(vmUuid);
};
