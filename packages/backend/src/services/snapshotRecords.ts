// The snapshots libvirt has on record for a VM. Only read here.

import { parseSnapshotXml, type SnapshotRecord } from '../lib/snapshotXml.js';
import { isBatchWord } from '../lib/virshBatch.js';
import { notFound } from '../lib/httpError.js';
import { validateVmName } from '../lib/validate.js';
import { needVm, virsh } from './domain.js';
import { virshBatch } from './safeExec.js';

/**
 * Every snapshot of a VM, oldest first. Throws if libvirt can't say: "it has none" is what lets a
 * disk be moved or its layers be deleted.
 */
export async function readSnapshots(nameOrId: string): Promise<SnapshotRecord[]> {
  const name = validateVmName(nameOrId);
  const names = (await virsh(['snapshot-list', name, '--name'])).split('\n').map((line) => line.trim()).filter(Boolean);
  if (names.length === 0) return [];
  // One made outside VirtPilot can have any name, and those can't share a process.
  const plain = names.filter(isBatchWord);
  const answers = new Map((await virshBatch(plain.map((snap) => ['snapshot-dumpxml', name, snap]))).map((xml, i) => [plain[i], xml]));
  const records: SnapshotRecord[] = [];
  for (const snap of names) {
    const xml = answers.get(snap) ?? await virsh(['snapshot-dumpxml', name, '--snapshotname', snap]);
    records.push(parseSnapshotXml(xml));
  }
  return records.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** One snapshot with everything in it, a VNC password included, as it is there to be defined again. */
export async function readSnapshot(nameOrId: string, snapshotName: string): Promise<{ record: SnapshotRecord; xml: string }> {
  const name = validateVmName(nameOrId);
  try {
    const xml = await virsh(['snapshot-dumpxml', name, '--snapshotname', snapshotName, '--security-info']);
    return { record: parseSnapshotXml(xml), xml };
  } catch (err) {
    if (/snapshot not found|no domain snapshot/i.test(String((err as { stderr?: unknown })?.stderr ?? ''))) {
      await needVm(name);
      throw notFound('Snapshot not found');
    }
    throw err;
  }
}

/** The one a VM was last put back to or had taken, which its next one comes after. */
export async function currentSnapshot(nameOrId: string): Promise<string | null> {
  try {
    return (await virsh(['snapshot-current', validateVmName(nameOrId), '--name'])).trim() || null;
  } catch (err) {
    if (/no current snapshot/i.test(String((err as { stderr?: unknown })?.stderr ?? ''))) return null;
    throw err;
  }
}

export const namesOf = (records: readonly SnapshotRecord[]): string => records.map((record) => `"${record.name}"`).join(', ');
