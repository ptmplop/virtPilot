import { describe, it, expect } from 'vitest';
import { nvramOf } from './nvram.js';

describe('nvramOf', () => {
  it('finds the file, whatever libvirt says beside it', () => {
    expect(nvramOf("<os><nvram template='/usr/share/OVMF/OVMF_VARS_4M.fd'>/vms/a/a-nvram.fd</nvram></os>")).toBe('/vms/a/a-nvram.fd');
    expect(nvramOf('<os><nvram>/vms/R&amp;D/a-nvram.fd</nvram></os>')).toBe('/vms/R&D/a-nvram.fd');
  });

  it('finds it in the other form libvirt takes, and none where they are in no file', () => {
    expect(nvramOf("<os><nvram template='/usr/share/OVMF/OVMF_VARS_4M.fd' type='file'>\n      <source file='/vms/R&amp;D/a.fd'/>\n    </nvram></os>")).toBe('/vms/R&D/a.fd');
    expect(nvramOf("<os><nvram type='block'>\n      <source dev='/dev/vg/a_vars'/>\n    </nvram></os>")).toBeNull();
  });

  it('has none for a BIOS VM, nor for one whose file libvirt has yet to name', () => {
    expect(nvramOf("<os><type arch='x86_64'>hvm</type></os>")).toBeNull();
    expect(nvramOf("<os><nvram template='/usr/share/OVMF/OVMF_VARS_4M.fd'/></os>")).toBeNull();
  });
});
