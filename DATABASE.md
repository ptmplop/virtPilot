# Database (SQLite)

VirtPilot uses an embedded SQLite database for state that needs to survive
restarts but doesn't fit the "live from libvirt" model. Most VM state is still
queried directly via `virsh`; the database is reserved for things libvirt
itself doesn't track: metrics history, storage directories and the disks in
them, sessions signed out early, and what has to outlive a restart.

## File location

```
$STORAGE_ROOT/virtpilot.db        # default: /var/lib/virtpilot/virtpilot.db
$STORAGE_ROOT/virtpilot.db-wal    # write-ahead log (transient)
$STORAGE_ROOT/virtpilot.db-shm    # shared-memory index (transient)
```

The DB file is created on first boot if missing. It lives under the same
storage root as templates/ISOs/VMs, so a single `STORAGE_ROOT` env var moves
everything together.

While it can't be opened, VMs, networks, firewalls and the log work all the
same, and what needs it says which file it is. A damaged one can be moved away:
the next start makes a new one with the first storage directory in it, and the
disks its VMs have there. Others have to be added again, and what is on them is
then back. The metrics history is gone, and a session signed out within the last
day counts again until it expires.

## Driver

[`better-sqlite3`](https://github.com/WiseLibs/better-sqlite3) — synchronous,
in-process, no daemon. Chosen because:

- Synchronous fits Node's single-threaded event loop without async overhead;
  prepared statements are essentially zero-cost.
- Version 12 ships prebuilt binaries for Node 22 and newer, so `npm install`
  doesn't need to compile native code on the host. On Node 20 it compiles, with
  the build tools (`build-essential`, `python3`) that `install.sh` puts in. The
  root `package.json` names it in `allowScripts`: from npm 12 on, a package's
  install script runs only if it is listed there, and without its own there is
  no database module.
- WAL mode tolerates the read-during-write pattern the metrics endpoint uses.

## Pragmas

Set on every connection (see [packages/backend/src/services/db.ts](packages/backend/src/services/db.ts)):

| Pragma                | Value      | Why                                           |
| --------------------- | ---------- | --------------------------------------------- |
| `journal_mode`        | `WAL`      | concurrent reads while sampler writes         |
| `synchronous`         | `NORMAL`   | safe with WAL; faster than `FULL`             |
| `foreign_keys`        | `ON`       | enforce relational constraints if added later |

## Migrations

Schema versioning uses SQLite's `user_version` PRAGMA. Each migration is an
entry in the `migrations` array in [db.ts](packages/backend/src/services/db.ts):

```ts
{
  version: 1,
  up: (db) => {
    db.exec(`CREATE TABLE ...`);
  },
}
```

On boot, `runMigrations` runs every entry whose `version > user_version` inside
a transaction, then bumps `user_version`. Migrations are append-only — never
edit a previous entry; add a new one.

A new version of VirtPilot upgrades the file in place, and nothing undoes a
migration. An older release still starts on a newer file, as it only runs the
migrations it knows and ignores the other tables.

## Current schema

| Version | Added                                                             |
| ------- | ----------------------------------------------------------------- |
| 1       | `vm_metrics`                                                      |
| 2       | `system_metrics`                                                  |
| 3       | `storage_dirs`, `vm_disk_locations`                               |
| 4       | `revoked_tokens`                                                  |
| 5       | `vm_metrics_hourly`, `system_metrics_hourly`                      |
| 6       | `known_mounts`                                                    |
| 7       | `running_upgrades`                                                |

### `vm_metrics`

Per-VM time-series samples written by the metrics sampler at 30-second cadence.

| Column           | Type    | Notes                                  |
| ---------------- | ------- | -------------------------------------- |
| `vm_uuid`        | TEXT    | libvirt domain UUID, so a rename changes nothing |
| `ts`             | INTEGER | unix ms                                |
| `cpu_percent`    | REAL    | 0–100, normalised across vCPUs         |
| `mem_used_mb`    | INTEGER | guest-reported via balloon if present  |
| `mem_total_mb`   | INTEGER |                                        |
| `disk_read_bps`  | REAL    | bytes/sec, summed across block devices |
| `disk_write_bps` | REAL    |                                        |
| `net_rx_bps`     | REAL    | bytes/sec, summed across interfaces    |
| `net_tx_bps`     | REAL    |                                        |

- Primary key: `(vm_uuid, ts)`
- Index: `idx_vm_metrics_ts` on `ts` (for the prune sweep)
- Retention: 36 hours, pruned every ~30 minutes (60 sampler ticks). Older data
  lives on in the hourly rollup below rather than being discarded.
- Range queries downsample on read: `1h` returns raw 30s samples
  (~120 points); `24h` aggregates into 5-minute buckets via SQL `AVG`
  (~288 points). `7d` and `30d` read the rollup instead.

`system_metrics` holds the same for the host, with `ts` alone as its key.

### `vm_metrics_hourly` / `system_metrics_hourly`

Hourly rollups of the two raw tables, same columns with `ts` truncated to the
hour. Written by the samplers' prune cycle, which folds every *completed* hour
into them (`INSERT OR REPLACE`, so a re-run is harmless) before deleting raw
rows past their retention.

The split exists because 30-second samples are the right resolution for "what
is this VM doing now" and hopeless as a retention policy — keeping them for a
month is millions of rows. Raw is kept 36 hours (slightly beyond the 24h view
it serves, so the chart's left edge is never empty if a rollup runs late);
hourly is kept 90 days and serves the `7d` and `30d` ranges.

### `storage_dirs`

One row per storage directory: `id`, `name` and `path` (both unique), `purposes`
(a JSON list of `templates`, `isos`, `vmDisks`), one `is_default_*` flag per
purpose and `created_at`. The folder under `STORAGE_ROOT` is seeded as the first
one, "Local". `services/storageDirService.ts` owns it. `uninstall.sh` reads the
paths too, to say which folders it leaves alone.

### `vm_disk_locations`

Which storage directory a VM's disk was made in: `vm_uuid`, `disk_filename` (which
also takes a path below the VM's folder), `storage_dir_id`. It answers "whose is
this?" while the volume is away and for a VM libvirt no longer has. **libvirt's
own definition is what says where a disk is**; a row that disagrees is the one
that is wrong. The disks already in a folder are put on record when it is
registered (`disksIn` in `services/storageDirService.ts`), as a new database knows
of none: those of VMs this host has a folder for, as a share can hold another host's.

### `known_mounts`

`path` and the `mount_point` it was last seen on, for every storage directory and
the backup folder. Without the mount the path is still there, as an empty folder on
the disk underneath, and this row is what tells the two apart, across restarts too.
A folder on the root file system has no row. `services/storageHealth.ts` owns it.

### `revoked_tokens`

SHA-256 of every session signed out before its time, with its expiry, which is when
the row goes. `lib/tokenStore.ts` owns it.

### `running_upgrades`

`which` (`virtpilot` or `packages`) and `since`, for an upgrade under way in a unit
of its own. Either can restart the backend, and this is how the next one knows that
there is a log entry still to write (`resumeUpgradeRecords`).

## Lifecycle hooks

`DELETE /api/vms/:uuid` clears what a VM leaves behind, each on its own so that one
failing doesn't stop the rest: `deleteVmMetrics(uuid)` for its history and
`deleteDiskLocation(uuid, file)` for each disk that went with it. Everything is keyed
on the UUID, so renaming a VM touches nothing here.

## Adding a new table

1. Open [db.ts](packages/backend/src/services/db.ts).
2. Append a new migration to the `migrations` array with the next version
   number. Use `db.exec` for the DDL.
3. Create a service module under
   [packages/backend/src/services/](packages/backend/src/services/) that calls
   `getDb()` and uses prepared statements. Cache the prepared statement at
   module level — `db.prepare` is cheap but not free.
4. If the data is per-VM, key it on the UUID and add its `delete*` to the list
   in [packages/backend/src/routes/vms.ts](packages/backend/src/routes/vms.ts)
   (`DELETE /:uuid`), so that a deleted VM leaves nothing behind.

## Backups

The DB file is part of `STORAGE_ROOT` and will be included in any
filesystem-level backup of that directory. There's no separate dump command —
SQLite's WAL means a hot copy may need `.backup` semantics; for a clean copy,
stop the service first.

## Operating notes

- The DB connection is a singleton (`getDb()`); do not open additional
  handles — they would compete for the WAL.
- Sampling and pruning never throw out of `vmMetricsService`; DB errors are
  swallowed so a transient I/O issue can't crash the sampler loop.
- The DB file is owned by the user the systemd service runs as, `virtpilot`. A
  root process that opens it (a script, `sqlite3`) can leave `-wal` and `-shm`
  files the service can't write: open it with `-readonly`.
- The rest of the state is JSON beside it in `STORAGE_ROOT`: networks, port
  forwards, DHCP reservations, static addresses, schedules, SSH keys, settings, VM
  metadata and the log. Every one is replaced whole through `lib/jsonFile.ts`
  (write, sync, rename), so a crash or a full disk leaves the old one.
