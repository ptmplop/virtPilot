import path from 'path';
import { randomUUID } from 'crypto';
import { config } from '../config.js';
import { getUserSettings } from './userSettingsService.js';
import { readJsonList, writeJsonList } from '../lib/jsonFile.js';
import { plainDashes } from '../lib/plainDashes.js';

/** Everything there can be an entry for. Each has its words in the frontend's `pages/Logs.tsx`, which a test checks. */
export const LOG_TYPES = [
  'vm.create', 'vm.clone', 'vm.rename', 'vm.delete', 'vm.start', 'vm.boot-once', 'vm.stop', 'vm.stop.force', 'vm.reboot', 'vm.reboot.force',
  'vm.autostart.set', 'vm.autostart.late', 'vm.resources.update', 'vm.boot-order.set',
  'vm.disk.attach', 'vm.disk.detach', 'vm.disk.resize', 'vm.disk.move', 'vm.disk.download', 'vm.disk.delete', 'vm.disk.orphan.delete',
  'vm.cdrom.attach', 'vm.cdrom.detach',
  'vm.nic.attach', 'vm.nic.detach', 'vm.nic.bandwidth', 'vm.nic.lock-ip', 'vm.nic.unlock-ip',
  'vm.device.attach', 'vm.device.detach', 'vm.device.keep',
  'vm.snapshot.create', 'vm.snapshot.delete', 'vm.snapshot.revert', 'vm.snapshot.export',
  'vm.firewall.apply', 'vm.firewall.extend', 'vm.firewall.sync', 'vm.firewall.restore',
  'backup.create', 'backup.verify', 'backup.restore', 'backup.restore.new', 'backup.delete', 'backup.sweep', 'backup.schedule.set', 'backup.schedule.delete',
  'network.create', 'network.delete', 'network.vxlan.peers', 'network.port-forward.create', 'network.port-forward.update', 'network.port-forward.delete',
  'template.upload', 'template.download', 'template.move', 'template.rename', 'template.delete',
  'iso.upload', 'iso.download', 'iso.move', 'iso.rename', 'iso.delete',
  'storage.create', 'storage.update', 'storage.delete',
  'host.device.keep', 'host.device.release', 'host.device.vfs',
  'ssh-key.create', 'ssh-key.delete', 'settings.update', 'settings.2fa.on', 'settings.2fa.off',
  'system.apt.upgrade', 'system.virtpilot.upgrade',
] as const;
export type LogType = typeof LOG_TYPES[number];

export interface LogEntry {
  id: string;
  timestamp: string;
  type: LogType;
  /** Friendly display label captured at write time — survives renames as a snapshot */
  subject: string;
  /** UUID identity for VM-scoped events; lets the UI group entries across renames */
  subjectUuid?: string;
  status: 'success' | 'error';
  output?: string;
  durationMs?: number;
}

const logsFile = () => path.join(config.storageRoot, 'logs.json');

// Serialise all writes to prevent concurrent file corruption
let writeQueue: Promise<void> = Promise.resolve();

async function readLogs(): Promise<LogEntry[]> {
  return (await readJsonList(logsFile())) as LogEntry[];
}

export async function appendLog(entry: Omit<LogEntry, 'id' | 'timestamp'>): Promise<void> {
  // The .catch() is load-bearing: writeQueue is the tail of the chain, so a
  // single failure (unreadable settings, full disk) would leave it permanently
  // rejected — every later append would no-op and every caller awaiting one
  // would reject. Swallow it here instead; the activity log is a record of the
  // operation, not part of it, so a failed write must not fail the VM action.
  writeQueue = writeQueue
    .then(async () => {
      const { maxLogs } = await getUserSettings();
      const logs = await readLogs();
      const newEntry: LogEntry = {
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        ...entry,
      };
      logs.unshift(newEntry);
      if (logs.length > maxLogs) logs.length = maxLogs;
      // Never in place: that empties the file first, so on a full disk every entry was lost, just
      // when they were wanted (before 2.18.0).
      await writeJsonList(logsFile(), logs);
    })
    .catch((err: unknown) => {
      console.error('[logs] Could not append activity log entry:', err instanceof Error ? err.message : err);
    });
  return writeQueue;
}

export async function getLogs(): Promise<LogEntry[]> {
  // Entries written before 2.13.2 may carry long dashes in their output; the file keeps them, the
  // page doesn't. The subject is a name someone typed, so it is shown exactly as they wrote it.
  return (await readLogs()).map((e) => (e.output === undefined ? e : { ...e, output: plainDashes(e.output) }));
}

export async function clearLogs(): Promise<void> {
  const op = writeQueue.then(async () => {
    await writeJsonList(logsFile(), []);
  });
  // The caller asked for this one explicitly, so it still sees the failure
  // (the route is wrapped by asyncHandler and answers 500) — but the queue
  // itself must stay resolvable for every subsequent write.
  writeQueue = op.catch(() => undefined);
  return op;
}
