import { describe, expect, it } from 'vitest';
import { parseUnitState } from './unitState.js';

// What `systemctl show --timestamp=unix` prints on systemd 255 (Ubuntu 24.04).
const shown = (state: string, result = 'success', status = 0, since = '@1798679069') =>
  `Result=${result}\nExecMainStatus=${status}\nActiveState=${state}\nInactiveExitTimestamp=${since}\n`;

describe('parseUnitState', () => {
  it.each(['active', 'activating', 'deactivating', 'reloading'])('has one that is %s as running', (state) => {
    expect(parseUnitState(shown(state))?.running).toBe(true);
  });

  it('says when it was started', () => {
    expect(parseUnitState(shown('active'))?.since).toBe(1798679069);
  });

  it('says how one ended that failed', () => {
    expect(parseUnitState(shown('failed', 'exit-code', 7))).toEqual({ running: false, since: 1798679069, exitCode: 7 });
    expect(parseUnitState(shown('failed', 'signal', 15))?.exitCode).toBe(15);
  });

  it('has a failure with no status as one all the same', () => {
    expect(parseUnitState(shown('failed', 'oom-kill', 0))?.exitCode).toBe(1);
  });

  it('has one that systemd no longer knows as ended well, which is when it forgets them', () => {
    expect(parseUnitState(shown('inactive', 'success', 0, ''))).toEqual({ running: false, exitCode: 0 });
  });

  it('does not take no answer for an end', () => {
    expect(parseUnitState('')).toBeNull();
    expect(parseUnitState('Failed to get properties: Transport endpoint is not connected\n')).toBeNull();
  });
});
