import { describe, expect, it } from 'vitest';
import { isStillLeftOff, wasLeftOff } from './lateStart.js';

// As virsh 10.0 prints them.
const info = (autostart: 'enable' | 'disable') => [
  'Id:             -',
  'Name:           mail',
  'UUID:           135a774c-1a0b-43b4-9d88-a3cb6d1812e1',
  'OS Type:        hvm',
  'State:          shut off',
  'CPU(s):         2',
  'Max memory:     2097152 KiB',
  'Used memory:    2097152 KiB',
  'Persistent:     yes',
  `Autostart:      ${autostart}`,
  'Managed save:   no',
  'Security model: apparmor',
  'Security DOI:   0',
].join('\n');

describe('a VM that did not start with the host', () => {
  it('is one that is set to and could not', () => {
    expect(wasLeftOff(info('enable'), 'shut off (failed)\n')).toBe(true);
    expect(wasLeftOff(info('disable'), 'shut off (failed)\n')).toBe(false);
  });

  it('is not one that is running, or that somebody shut down', () => {
    for (const state of ['running (booted)', 'shut off (shutdown)', 'shut off (destroyed)', 'shut off (crashed)', 'shut off (unknown)', 'paused (I/O error)']) {
      expect(wasLeftOff(info('enable'), state), state).toBe(false);
    }
  });

  it('stays one when libvirt was restarted and has forgotten why it is off', () => {
    expect(isStillLeftOff(info('enable'), 'shut off (unknown)')).toBe(true);
    expect(isStillLeftOff(info('enable'), 'shut off (failed)')).toBe(true);
  });

  it('stops being one when it has run, was told not to start with the host or is gone', () => {
    expect(isStillLeftOff(info('enable'), 'running (booted)')).toBe(false);
    expect(isStillLeftOff(info('enable'), 'shut off (shutdown)')).toBe(false);
    expect(isStillLeftOff(info('disable'), 'shut off (failed)')).toBe(false);
    expect(isStillLeftOff(null, null)).toBe(false);
  });
});
