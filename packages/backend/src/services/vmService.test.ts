import { describe, it, expect } from 'vitest';
import { explainMissingNetwork, mergeNicDefinitions, parseInterfacesFromXml, parseNetInfoBridge, withBridgeSources } from './vmService.js';

describe('withBridgeSources', () => {
  const networks = [{ bridge: 'vpbr100', libvirtName: 'virtpilot-6adce98d' }, { bridge: 'br0' }];
  const nic = (type: string, source: string) => ({ mac: '52:54:00:00:00:01', model: 'virtio', target: '-', type, source });

  it('gives a NIC attached by the network\'s name its bridge, and keeps how it is attached', () => {
    expect(withBridgeSources([nic('network', 'virtpilot-6adce98d')], networks)).toEqual([nic('network', 'vpbr100')]);
  });

  it('leaves a NIC on a bridge alone', () => {
    expect(withBridgeSources([nic('bridge', 'vpbr100'), nic('bridge', 'br0')], networks)).toEqual([nic('bridge', 'vpbr100'), nic('bridge', 'br0')]);
  });

  // A device can't be called this: `virtpilot-<id>` is over the kernel's 15 characters, and a foreign
  // network with the name of a real device is left out of the list by osBridgeOwners.
  it('knows a running VM says bridge of a NIC on a libvirt network in bridge mode, and keeps it one row', () => {
    const owner = [{ bridge: 'br0', libvirtName: 'host-bridge' }];
    expect(withBridgeSources([nic('bridge', 'host-bridge')], owner)).toEqual([nic('bridge', 'br0')]);
    expect(mergeNicDefinitions(withBridgeSources([nic('bridge', 'host-bridge')], owner), withBridgeSources([nic('network', 'host-bridge')], owner)))
      .toEqual([{ ...nic('bridge', 'br0'), savedType: 'network' }]);
  });

  it('never takes a macvtap NIC for a bridge', () => {
    expect(withBridgeSources([nic('direct', 'macv')], [{ bridge: 'br0', libvirtName: 'macv' }])).toEqual([nic('direct', 'macv')]);
  });

  it('keeps the name of a libvirt network VirtPilot doesn\'t know', () => {
    expect(withBridgeSources([nic('network', 'default')], networks)).toEqual([nic('network', 'default')]);
  });

  it('matches on the libvirt name, not the bridge', () => {
    expect(withBridgeSources([nic('network', 'br0')], networks)).toEqual([nic('network', 'br0')]);
  });

  it('does not touch the list it was given', () => {
    const given = [nic('network', 'virtpilot-6adce98d')];
    withBridgeSources(given, networks);
    expect(given[0].source).toBe('virtpilot-6adce98d');
  });
});

describe('mergeNicDefinitions', () => {
  const nic = (mac: string, target: string) => ({ mac, model: 'virtio', target, type: 'bridge', source: 'vp0' });

  it('leaves a NIC in both as it was, with its tap', () => {
    expect(mergeNicDefinitions([nic('52:54:00:00:00:01', 'vnet0')], [nic('52:54:00:00:00:01', '-')]))
      .toEqual([nic('52:54:00:00:00:01', 'vnet0')]);
  });

  it('finds a NIC saved for the next boot, which the live listing hides', () => {
    expect(mergeNicDefinitions([nic('52:54:00:00:00:01', 'vnet0')], [nic('52:54:00:00:00:01', '-'), nic('52:54:00:00:00:02', '-')]))
      .toEqual([nic('52:54:00:00:00:01', 'vnet0'), { ...nic('52:54:00:00:00:02', '-'), onlyIn: 'saved' }]);
  });

  it('marks a NIC plugged in only until the next boot', () => {
    expect(mergeNicDefinitions([nic('52:54:00:00:00:01', 'vnet0')], []))
      .toEqual([{ ...nic('52:54:00:00:00:01', 'vnet0'), onlyIn: 'live' }]);
  });

  it('matches MACs whatever their case', () => {
    expect(mergeNicDefinitions([nic('52:54:00:AA:00:01', 'vnet0')], [nic('52:54:00:aa:00:01', '-')]))
      .toEqual([nic('52:54:00:AA:00:01', 'vnet0')]);
  });

  it('keeps both when the saved definition has the MAC on another network', () => {
    const live = nic('52:54:00:00:00:01', 'vnet0');
    const saved = { ...nic('52:54:00:00:00:01', '-'), source: 'vp1' };
    expect(mergeNicDefinitions([live], [saved])).toEqual([{ ...live, onlyIn: 'live' }, { ...saved, onlyIn: 'saved' }]);
  });

  it('keeps one NIC when a running VM calls it something else, as on a libvirt network in bridge mode', () => {
    const live = nic('52:54:00:00:00:01', 'vnet0');
    const saved = { ...nic('52:54:00:00:00:01', '-'), type: 'network' };
    expect(mergeNicDefinitions([live], [saved])).toEqual([{ ...live, savedType: 'network' }]);
  });

  it('has nothing to mark on a stopped VM, whose two listings agree', () => {
    const both = [nic('52:54:00:00:00:01', '-'), nic('52:54:00:00:00:02', '-')];
    expect(mergeNicDefinitions(both, both)).toEqual(both);
  });
});

describe('explainMissingNetwork', () => {
  const networks = [{ bridge: 'vpbr100', libvirtName: 'virtpilot-6adce98d' }, { bridge: 'br0' }];

  it('names the bridge of a NIC on a bridge that has gone', () => {
    expect(explainMissingNetwork("error: Cannot get interface MTU on 'vp2': No such device", networks))
      .toBe('This VM has a NIC on vp2, and that network is not running on this host. Check it on the Networks page, or remove the NIC.');
  });

  it('says the same of a NIC attached by the name of a network VirtPilot knows', () => {
    const said = 'This VM has a NIC on vpbr100, and that network is not running on this host. Check it on the Networks page, or remove the NIC.';
    expect(explainMissingNetwork("error: Requested operation is not valid: network 'virtpilot-6adce98d' is not active", networks)).toBe(said);
    expect(explainMissingNetwork("error: Network not found: no network with matching name 'virtpilot-6adce98d'", networks)).toBe(said);
  });

  it('points at virsh, not the Networks page, for a stopped network VirtPilot doesn\'t know', () => {
    const said = explainMissingNetwork("error: Requested operation is not valid: network 'default' is not active", networks);
    expect(said).toContain('virsh net-start default');
    expect(said).not.toContain('Networks page');
  });

  it('says a network VirtPilot doesn\'t know has gone, when it has', () => {
    const said = explainMissingNetwork("error: Network not found: no network with matching name 'lab'", networks);
    expect(said).toContain('lab, which no longer exists');
    expect(said).not.toContain('Networks page');
  });

  it('has nothing to say about any other failure', () => {
    expect(explainMissingNetwork('error: internal error: qemu unexpectedly closed the monitor', networks)).toBeNull();
  });
});

describe('parseNetInfoBridge', () => {
  it('reads the bridge of a libvirt network', () => {
    expect(parseNetInfoBridge('Name:           rig\nUUID:           x\nActive:         yes\nBridge:         rigos0\n')).toBe('rigos0');
  });
  it('finds none on a network in macvtap mode', () => {
    expect(parseNetInfoBridge('Name:           macv\nActive:         yes\nPersistent:     yes\n')).toBeNull();
  });
});

describe('parseInterfacesFromXml', () => {
  it('reads every NIC in the order the XML has them, however it is attached', () => {
    const xml = `<domain><devices>
      <disk type='file'><source file='/x'/><target dev='vda'/></disk>
      <interface type='network'><mac address='52:54:00:00:00:01'/><source network='virtpilot-1'/><model type='virtio'/></interface>
      <interface type='bridge'><mac address="52:54:00:00:00:02"/><source bridge="vp0"/><model type="e1000"/></interface>
      <interface type='direct'><mac address='52:54:00:00:00:03'/><source dev='eth0' mode='bridge'/></interface>
      <interface type='user'><mac address='52:54:00:00:00:04'/></interface>
    </devices></domain>`;
    expect(parseInterfacesFromXml(xml)).toEqual([
      { mac: '52:54:00:00:00:01', model: 'virtio', source: 'virtpilot-1' },
      { mac: '52:54:00:00:00:02', model: 'e1000', source: 'vp0' },
      { mac: '52:54:00:00:00:03', model: '-', source: 'eth0' },
      { mac: '52:54:00:00:00:04', model: '-', source: '-' },
    ]);
  });
  it('has nothing to say of a VM with no NICs', () => {
    expect(parseInterfacesFromXml('<domain><devices></devices></domain>')).toEqual([]);
  });
});

describe('parseInterfacesFromXml, a running VM on a libvirt network', () => {
  it('goes by the network, which is what is in the saved definition, and not its bridge', () => {
    const xml = `<interface type='bridge'><mac address='52:54:00:00:00:01'/><source network='lab' portid='x' bridge='virbr7'/><model type='virtio'/></interface>`;
    expect(parseInterfacesFromXml(xml)[0].source).toBe('lab');
  });
});
