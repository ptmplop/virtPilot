import { describe, it, expect } from 'vitest';
import { hasMemory, insideRecordXml, parseSnapshotXml, withParent } from './snapshotXml.js';

const domain = (tag: string, boot: string) => `  <${tag} type='kvm'>
    <name>web &amp; db</name>
    <os><boot dev='${boot}'/></os>
    <devices>
      <disk type='file' device='disk'>
        <driver name='qemu' type='qcow2'/>
        <source file='/srv/vms/a b/disk.qcow2'/>
        <target dev='vda' bus='virtio'/>
      </disk>
    </devices>
  </${tag}>`;

const snapshot = (inside: string, disks: string, state = 'disk-snapshot') => `<domainsnapshot>
  <name>before-upgrade</name>
  <description>a &lt;b&gt;</description>
  <state>${state}</state>
  <parent>
    <name>older</name>
  </parent>
  <creationTime>1798000000</creationTime>
  <disks>
${disks}
  </disks>
${inside}
</domainsnapshot>`;

const LAYER = `    <disk name='vda' snapshot='external' type='file'>
      <driver type='qcow2'/>
      <source file='/srv/vms/a b/u-vda-before-upgrade.qcow2'/>
    </disk>
    <disk name='sda' snapshot='no'/>`;

describe('parseSnapshotXml', () => {
  it('reads its own name, not its parent\'s or its VM\'s', () => {
    const s = parseSnapshotXml(snapshot(domain('domain', 'hd'), LAYER));
    expect(s).toMatchObject({ name: 'before-upgrade', parent: 'older', description: 'a <b>', state: 'disk-snapshot', createdAt: new Date(1798000000000).toISOString() });
    expect(s.layers).toEqual([{ target: 'vda', file: '/srv/vms/a b/u-vda-before-upgrade.qcow2' }]);
    expect(s.disks[0]).toMatchObject({ target: 'vda', source: '/srv/vms/a b/disk.qcow2', format: 'qcow2' });
  });

  it('takes the definition a running VM had, not the copy that was running', () => {
    const s = parseSnapshotXml(snapshot(`${domain('domain', 'cdrom')}\n${domain('inactiveDomain', 'hd')}`, LAYER));
    expect(s.domainXml).toMatch(/^<domain type='kvm'>[\s\S]*<boot dev='hd'\/>[\s\S]*<\/domain>$/);
    expect(s.domainXml).not.toContain('cdrom');
    expect(s.disks).toHaveLength(1);
  });

  it('tells one kept inside the images from one with layers, and one with memory', () => {
    const inside = parseSnapshotXml(snapshot(domain('domain', 'hd'), "    <disk name='vda' snapshot='internal'/>", 'running'));
    expect(inside.layers).toEqual([]);
    expect(hasMemory(inside)).toBe(true);
    expect(hasMemory(parseSnapshotXml(snapshot(domain('domain', 'hd'), LAYER)))).toBe(false);
  });
});

describe('insideRecordXml', () => {
  const of = { name: 'cold', description: 'a <b>', parent: 'older', createdAt: new Date(1798000000_900), domainXml: domain('domain', 'hd'), targets: ['vda'], others: ['sda'] };

  it('reads back as what it was made of', () => {
    const s = parseSnapshotXml(insideRecordXml(of));
    expect(s).toMatchObject({ name: 'cold', description: 'a <b>', parent: 'older', state: 'shutoff', layers: [], createdAt: new Date(1798000000_000).toISOString() });
    expect(s.disks[0]).toMatchObject({ target: 'vda', source: '/srv/vms/a b/disk.qcow2' });
    expect(hasMemory(s)).toBe(false);
  });

  it('says which disks are in it, and leaves out what there is none of', () => {
    const xml = insideRecordXml({ ...of, description: '', parent: null });
    expect(xml).toContain("<disk name='vda' snapshot='internal'/>");
    expect(xml).toContain("<disk name='sda' snapshot='no'/>");
    expect(xml).not.toMatch(/<description>|<parent>|undefined|null/);
  });
});

describe('withParent', () => {
  const xml = snapshot(domain('domain', 'hd'), LAYER);

  it('puts a snapshot after another one, and changes nothing else', () => {
    const moved = withParent(xml, 'a & b');
    expect(parseSnapshotXml(moved)).toEqual({ ...parseSnapshotXml(xml), parent: 'a & b' });
    expect(withParent(moved, 'older')).toBe(xml);
  });

  it('makes it a first one', () => {
    const first = withParent(xml, null);
    expect(first).not.toContain('<parent>');
    expect(parseSnapshotXml(first)).toEqual({ ...parseSnapshotXml(xml), parent: null });
  });
});
