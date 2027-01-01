import { describe, expect, it } from 'vitest';
import { isAtWork, networkManagerFile, nicSpec, parseNetworkManagerState } from './networkManager.js';

const nat = { type: 'nat', bridge: 'vp0' };
const lan = { type: 'bridge', bridge: 'vp1', physicalNic: 'enp3s0', nicSpec: 'mac:52:54:00:aa:00:02' };
const listed = (file: string) => file.match(/^unmanaged-devices\+=(.*)$/m)?.[1].split(';').filter(Boolean);

describe('parseNetworkManagerState', () => {
  const PROFILE = 'f03444f4-b6cc-3ab5-9517-a175ed107fc4 | Wired connection 3';

  it('tells a card it is at from one it only could be', () => {
    expect(parseNetworkManagerState(`70 (connecting (getting IP configuration))\nyes\n${PROFILE}`)).toBe('busy');
    expect(parseNetworkManagerState(`100 (connected)\nyes\n${PROFILE}`)).toBe('busy');
    expect(parseNetworkManagerState('20 (unavailable)\nyes')).toBe('unplugged');
  });

  it('takes a card for let go only if somebody let go of it', () => {
    expect(parseNetworkManagerState(`30 (disconnected)\nno\n${PROFILE}`)).toBe('idle');
    expect(parseNetworkManagerState('20 (unavailable)\nno')).toBe('idle');
    expect(parseNetworkManagerState('30 (disconnected)\nyes')).toBe('idle');
    // No DHCP server has answered, which can be the host's own card after a power cut.
    expect(parseNetworkManagerState(`30 (disconnected)\nyes\n${PROFILE}`)).toBe('waiting');
    expect(parseNetworkManagerState(`120 (connection failed)\nyes\n${PROFILE}`)).toBe('waiting');
  });

  it('has nothing to say of one it leaves alone, and is not sure of no answer', () => {
    expect(parseNetworkManagerState('10 (unmanaged)\nyes')).toBe('none');
    expect(parseNetworkManagerState('0 (unknown)\nyes')).toBe('unknown');
    expect(parseNetworkManagerState('')).toBe('unknown');
  });
});

describe('isAtWork', () => {
  it('is only so once it has started, with networking on', () => {
    expect(isAtWork('started:enabled\n')).toBe(true);
    for (const said of ['starting:enabled\n', 'started:disabled\n', '', 'Error: NetworkManager is not running.']) expect(isAtWork(said)).toBe(false);
  });
});

describe('nicSpec', () => {
  const link = (more: object) => JSON.stringify([{ ifname: 'ens4', address: '52:54:00:AA:00:02', ...more }]);

  it("is a card's own address, whatever it has been set to", () => {
    expect(nicSpec('ens4', link({}), '0\n')).toBe('mac:52:54:00:aa:00:02');
    expect(nicSpec('ens4', link({ address: '52:54:00:aa:77:77', permaddr: '52:54:00:aa:00:02' }), '3\n')).toBe('mac:52:54:00:aa:00:02');
  });

  it('is the name of one that has another address after every boot', () => {
    expect(nicSpec('ens4f0v1', link({}), '1\n')).toBe('interface-name:ens4f0v1');
  });

  it('is nothing that would be read as something else', () => {
    expect(nicSpec('ib0', link({ address: '80:00:02:08:fe:80:00:00:00:00:00:00:00:02:c9:03:00:21:f8:41' }), '0')).toBeNull();
    expect(nicSpec('a;type:ethernet', link({}), '1')).toBeNull();
    expect(nicSpec('ens4', '[{}]', '0')).toBeNull();
    expect(nicSpec('ens4', '[]', '0')).toBeNull();
  });
});

describe('networkManagerFile', () => {
  it('names the bridges and the tunnels', () => {
    expect(listed(networkManagerFile([nat, { type: 'vxlan', bridge: 'vpbr100', vni: 100 }]))).toEqual(['interface-name:vp0', 'interface-name:vpbr100', 'interface-name:vpx100']);
  });

  it('adds to what other files say, and is read by NetworkManager as a list', () => {
    expect(networkManagerFile([nat, lan])).toMatch(/^\[keyfile\]\nunmanaged-devices\+=interface-name:vp0;interface-name:vp1;mac:52:54:00:aa:00:02$/m);
  });

  it('names a card from when its bridge takes it, and until its network goes', () => {
    expect(listed(networkManagerFile([nat, { ...lan, nicSpec: undefined }]))).toEqual(['interface-name:vp0', 'interface-name:vp1']);
    expect(listed(networkManagerFile([nat]))).toEqual(['interface-name:vp0']);
  });

  it("leaves the operator's own bridges out, those in an old record too", () => {
    expect(listed(networkManagerFile([{ type: 'existing-bridge', bridge: 'br0' }]))).toEqual([]);
    expect(listed(networkManagerFile([{ type: 'bridge', bridge: 'br0', nicSpec: 'mac:52:54:00:aa:00:02' }]))).toEqual([]);
  });

  it('takes nothing from a record edited by hand that would say more', () => {
    expect(listed(networkManagerFile([{ ...lan, nicSpec: 'mac:52:54:00:aa:00:02;type:ethernet' }]))).toEqual(['interface-name:vp1']);
  });
});
