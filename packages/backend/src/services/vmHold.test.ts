import { describe, it, expect } from 'vitest';
import { heldBecause, holdVm, HOLD_FROM_CHANGE, whileHolding } from './vmHold.js';

const VM = '0A1b2c3d-0000-4000-8000-000000000001';

describe('holding a VM', () => {
  it('keeps from it only what it says, whatever case its UUID is in', () => {
    const release = holdVm(VM, 'its snapshot is being exported', HOLD_FROM_CHANGE)!;
    expect(heldBecause(VM.toLowerCase(), 'disks')).toBe('its snapshot is being exported');
    expect(heldBecause(VM, 'delete')).toBeDefined();
    expect(heldBecause(VM, 'start')).toBeUndefined();
    release();
    expect(heldBecause(VM, 'disks')).toBeUndefined();
  });

  it('is one at a time, and says what is in the way', async () => {
    const release = holdVm(VM, 'its disk is being moved')!;
    expect(holdVm(VM, 'another')).toBeNull();
    await expect(whileHolding(VM, 'another', ['disks'], async () => 1)).rejects.toMatchObject({ status: 409, message: 'That has to wait: its disk is being moved.' });
    release();
  });

  it('lets go when the work fails, and never of somebody else\'s hold', async () => {
    await expect(whileHolding(VM, 'one', ['disks'], async () => { throw new Error('x'); })).rejects.toThrow('x');
    const first = holdVm(VM, 'first')!;
    first();
    const second = holdVm(VM, 'second')!;
    first();
    expect(heldBecause(VM, 'start')).toBe('second');
    second();
  });
});
