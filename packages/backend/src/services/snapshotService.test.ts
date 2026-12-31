import { describe, it, expect } from 'vitest';
import { unplugNicsInXml } from './snapshotService.js';

describe('unplugNicsInXml', () => {
  const xml = `<domainsnapshot><domain>
    <interface type='bridge'><mac address='52:54:00:00:00:01'/><source bridge='vp3'/><target dev='vnet4'/><model type='virtio'/><address type='pci' bus='0x01'/></interface>
    <interface type='network'><mac address='52:54:00:00:00:02'/><source network='lab' portid='x' bridge='vp4'/><model type='virtio'/></interface>
  </domain></domainsnapshot>`;

  it('leaves the guest its device, connected to nothing', () => {
    const out = unplugNicsInXml(xml, ['52:54:00:00:00:01']);
    expect(out).toContain("<interface type='ethernet'><mac address='52:54:00:00:00:01'/><model type='virtio'/><address type='pci' bus='0x01'/></interface>");
  });

  it('touches no other NIC', () => {
    expect(unplugNicsInXml(xml, ['52:54:00:00:00:01'])).toContain("<source network='lab' portid='x' bridge='vp4'/>");
  });

  it('does nothing with none to unplug', () => {
    expect(unplugNicsInXml(xml, [])).toBe(xml);
  });
});
