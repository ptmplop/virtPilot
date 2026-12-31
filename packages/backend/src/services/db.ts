import path from 'path';
import fs from 'fs';
import Database from 'better-sqlite3';
import type { Database as Db } from 'better-sqlite3';
import { config } from '../config.js';

let dbInstance: Db | null = null;

export function getDb(): Db {
  if (dbInstance) return dbInstance;

  fs.mkdirSync(config.storageRoot, { recursive: true });
  const dbPath = path.join(config.storageRoot, 'virtpilot.db');
  const db = new Database(dbPath);

  try {
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('foreign_keys = ON');

    runMigrations(db);
  } catch (err) {
    // It is tried again by whoever asks next, which is every few seconds.
    db.close();
    throw err;
  }

  dbInstance = db;
  return db;
}

interface Migration {
  version: number;
  up: (db: Db) => void;
}

const migrations: Migration[] = [
  {
    version: 1,
    up: (db) => {
      db.exec(`
        CREATE TABLE vm_metrics (
          vm_uuid        TEXT    NOT NULL,
          ts             INTEGER NOT NULL,
          cpu_percent    REAL    NOT NULL,
          mem_used_mb    INTEGER NOT NULL,
          mem_total_mb   INTEGER NOT NULL,
          disk_read_bps  REAL    NOT NULL,
          disk_write_bps REAL    NOT NULL,
          net_rx_bps     REAL    NOT NULL,
          net_tx_bps     REAL    NOT NULL,
          PRIMARY KEY (vm_uuid, ts)
        );
        CREATE INDEX idx_vm_metrics_ts ON vm_metrics (ts);
      `);
    },
  },
  {
    version: 2,
    up: (db) => {
      db.exec(`
        CREATE TABLE system_metrics (
          ts             INTEGER PRIMARY KEY,
          cpu_percent    REAL    NOT NULL,
          mem_used_mb    INTEGER NOT NULL,
          mem_total_mb   INTEGER NOT NULL,
          disk_read_bps  REAL    NOT NULL,
          disk_write_bps REAL    NOT NULL,
          net_rx_bps     REAL    NOT NULL,
          net_tx_bps     REAL    NOT NULL
        );
      `);
    },
  },
  {
    // Storage directories: operator-registered folders that hold templates,
    // ISOs, and/or VM disks. The default /var/lib/virtpilot dir gets seeded as
    // the first row at boot (see storageDirService.seedDefault).
    //
    // vm_disk_locations indexes every disk file across every storage dir so
    // the dashboard can enumerate VM disks without walking N filesystems on
    // every page load.
    version: 3,
    up: (db) => {
      db.exec(`
        CREATE TABLE storage_dirs (
          id                    TEXT    PRIMARY KEY,
          name                  TEXT    NOT NULL UNIQUE,
          path                  TEXT    NOT NULL UNIQUE,
          purposes              TEXT    NOT NULL,
          is_default_templates  INTEGER NOT NULL DEFAULT 0,
          is_default_isos       INTEGER NOT NULL DEFAULT 0,
          is_default_vm_disks   INTEGER NOT NULL DEFAULT 0,
          created_at            INTEGER NOT NULL
        );
        CREATE TABLE vm_disk_locations (
          vm_uuid          TEXT NOT NULL,
          disk_filename    TEXT NOT NULL,
          storage_dir_id   TEXT NOT NULL REFERENCES storage_dirs(id),
          PRIMARY KEY (vm_uuid, disk_filename)
        );
        CREATE INDEX idx_vm_disk_locations_storage_dir ON vm_disk_locations (storage_dir_id);
      `);
    },
  },
  {
    // Revoked JWTs. Held here rather than in memory because JWT_SECRET is
    // stable across restarts — and update.sh restarts the service on every
    // self-upgrade — so an in-memory list resurrected every logged-out token.
    // Only the SHA-256 of the token is stored; the raw token never touches
    // disk. Rows are pruned once past their original exp.
    version: 4,
    up: (db) => {
      db.exec(`
        CREATE TABLE revoked_tokens (
          token_hash TEXT    PRIMARY KEY,
          exp        INTEGER NOT NULL
        );
        CREATE INDEX idx_revoked_tokens_exp ON revoked_tokens (exp);
      `);
    },
  },
  {
    // Hourly rollups. Raw samples are written every 30s, which is the right
    // resolution for "what is this VM doing now" and hopeless as a retention
    // policy — 24h was the ceiling precisely because keeping 30s points for
    // longer means millions of rows. Completed hours are folded into these
    // tables and kept for months, so the dashboard can answer "is this host
    // running out of headroom" without the raw table growing without bound.
    //
    // Same columns as the raw tables, with `ts` truncated to the hour.
    version: 5,
    up: (db) => {
      db.exec(`
        CREATE TABLE vm_metrics_hourly (
          vm_uuid        TEXT    NOT NULL,
          ts             INTEGER NOT NULL,
          cpu_percent    REAL    NOT NULL,
          mem_used_mb    INTEGER NOT NULL,
          mem_total_mb   INTEGER NOT NULL,
          disk_read_bps  REAL    NOT NULL,
          disk_write_bps REAL    NOT NULL,
          net_rx_bps     REAL    NOT NULL,
          net_tx_bps     REAL    NOT NULL,
          PRIMARY KEY (vm_uuid, ts)
        );
        CREATE INDEX idx_vm_metrics_hourly_ts ON vm_metrics_hourly (ts);
        CREATE TABLE system_metrics_hourly (
          ts             INTEGER PRIMARY KEY,
          cpu_percent    REAL    NOT NULL,
          mem_used_mb    INTEGER NOT NULL,
          mem_total_mb   INTEGER NOT NULL,
          disk_read_bps  REAL    NOT NULL,
          disk_write_bps REAL    NOT NULL,
          net_rx_bps     REAL    NOT NULL,
          net_tx_bps     REAL    NOT NULL
        );
      `);
    },
  },
  {
    // Which mount a folder was last seen on: a storage folder's, or the backup
    // folder's. When that mount goes away the path still exists, as an empty
    // folder on the disk underneath, and this is what tells the two apart. A
    // folder on the root file system has no row.
    version: 6,
    up: (db) => {
      db.exec(`
        CREATE TABLE known_mounts (
          path        TEXT PRIMARY KEY,
          mount_point TEXT NOT NULL
        );
      `);
    },
  },
  {
    // An upgrade of the host's packages, or of VirtPilot, can restart this service on its way. What
    // is here was running when it stopped, and its log entry is still to be written.
    version: 7,
    up: (db) => {
      db.exec(`
        CREATE TABLE running_upgrades (
          which TEXT    PRIMARY KEY,
          since INTEGER NOT NULL
        );
      `);
    },
  },
];

function runMigrations(db: Db): void {
  const current = (db.pragma('user_version', { simple: true }) as number) ?? 0;
  for (const m of migrations) {
    if (m.version <= current) continue;
    const tx = db.transaction(() => {
      m.up(db);
      db.pragma(`user_version = ${m.version}`);
    });
    tx();
  }
}

export function closeDb(): void {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
}
