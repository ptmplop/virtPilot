// Where a systemd unit is in its life, from `systemctl show`, which answers for a unit it doesn't know too.

export const UNIT_PROPERTIES = 'ActiveState,Result,ExecMainStatus,InactiveExitTimestamp';

export interface UnitState {
  running: boolean;
  /** When it was started, in seconds, while systemd still has it. */
  since?: number;
  /** Once it has ended: 0 is well. One that ended well is gone at once, and reads the same as one that never was. */
  exitCode: number;
}

// `systemctl is-active` can't be asked: it exits 3 for all that isn't exactly `active`, a oneshot
// unit is `activating` for as long as it runs, and an upgrade was called done two seconds in.
const RUNNING = new Set(['activating', 'active', 'deactivating', 'reloading']);

/** Null if systemd gave no answer, as for a moment while it is itself upgraded. That is no end. */
export function parseUnitState(shown: string): UnitState | null {
  const field = (name: string) => shown.match(new RegExp(`^${name}=(.*)$`, 'm'))?.[1].trim();
  const state = field('ActiveState');
  if (!state) return null;
  const since = Number(field('InactiveExitTimestamp')?.replace(/^@/, ''));
  return {
    running: RUNNING.has(state),
    ...(since > 0 ? { since } : {}),
    // One that couldn't be run at all, or was out of memory, may have no status of its own.
    exitCode: field('Result') === 'success' ? 0 : Number(field('ExecMainStatus')) || 1,
  };
}
