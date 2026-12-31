import path from 'path';
import { randomUUID } from 'crypto';
import { config } from '../config.js';
import { getUserSettings } from './userSettingsService.js';
import { readJsonList, writeJsonList } from '../lib/jsonFile.js';
import { plainDashes } from '../lib/plainDashes.js';

export interface LogEntry {
  id: string;
  timestamp: string;
  type: string;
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
