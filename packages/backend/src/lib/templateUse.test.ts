import { describe, expect, it } from 'vitest';
import { whyNotFree, type TemplateUser } from './templateUse.js';

const vm = (name: string): TemplateUser => ({ name, as: 'vm' });
const kept = (name: string): TemplateUser => ({ name, as: 'kept' });
const unknown = (name: string): TemplateUser => ({ name, as: 'unknown' });

describe('whyNotFree', () => {
  it('has nothing against a template that nothing is built on', () => {
    expect(whyNotFree('debian.qcow2', 'deleted', [])).toBeNull();
  });

  it('refuses for a VM of this host, and says what to do', () => {
    expect(whyNotFree('debian.qcow2', 'deleted', [vm('web')])).toEqual({
      words: '"debian.qcow2" can\'t be deleted: 1 VM is built on it (web). Its disk holds only what has changed since, and can\'t be read without it. Delete that VM first.',
      ask: false,
    });
    expect(whyNotFree('debian.qcow2', 'moved', [vm('web'), vm('db')])?.words).toBe(
      '"debian.qcow2" can\'t be moved: 2 VMs are built on it (web, db). Their disks hold only what has changed since, and can\'t be read without it. Delete those VMs first.');
  });

  it('sends whoever kept a deleted VM\'s disks to where they are', () => {
    expect(whyNotFree('debian.qcow2', 'deleted', [kept('web')])?.words).toMatch(/\(web, deleted with its disks kept\)\. .* Delete its disks first, on the Storage page\.$/);
    expect(whyNotFree('debian.qcow2', 'deleted', [kept('web'), kept('db')])?.words).toMatch(/Delete their disks first, on the Storage page\.$/);
    expect(whyNotFree('debian.qcow2', 'deleted', [kept('web'), vm('db')])?.words).toMatch(/Delete those VMs first, and the kept disks on the Storage page\.$/);
  });

  it('asks where only disks of VMs it doesn\'t know are in the way', () => {
    expect(whyNotFree('debian.qcow2', 'deleted', [unknown('/mnt/san/vms/1')])).toEqual({
      words: '"debian.qcow2" was not deleted: a VM that this host doesn\'t know has a disk built on it, or on a file with the same path on another host (/mnt/san/vms/1). Without that file the disk can\'t be read.',
      ask: true,
    });
    expect(whyNotFree('debian.qcow2', 'moved', [unknown('/mnt/san/vms/1'), unknown('/mnt/san/vms/2')])).toEqual({
      words: '"debian.qcow2" was not moved: 2 VMs that this host doesn\'t know have disks built on it, or on a file with the same path on another host (/mnt/san/vms/1, /mnt/san/vms/2). Without that file the disks can\'t be read.',
      ask: true,
    });
  });

  it('never asks while a VM of this host, or a disk kept from one, is among them', () => {
    for (const ours of [vm('web'), kept('web')]) {
      const why = whyNotFree('debian.qcow2', 'deleted', [unknown('/mnt/san/vms/1'), ours]);
      expect(why?.ask).toBe(false);
      expect(why?.words).toContain('1 VM is built on it (web');
      expect(why?.words).not.toContain('/mnt/san');
    }
  });

  it('puts no other file under a disk, whoever\'s it is', () => {
    const why = whyNotFree('debian.qcow2', 'replaced', [unknown('/mnt/san/vms/1')]);
    expect(why?.ask).toBe(false);
    expect(why?.words).toMatch(/^"debian\.qcow2" was not replaced: .* If it can go all the same, delete it first\.$/);
  });

  it('names a few of many', () => {
    const names = Array.from({ length: 9 }, (_, i) => vm(`vm${i}`));
    expect(whyNotFree('debian.qcow2', 'deleted', names)?.words).toContain('9 VMs are built on it (vm0, vm1, vm2, vm3, vm4 and 4 more)');
    const folders = names.map(({ name }) => unknown(`/mnt/san/vms/${name}`));
    expect(whyNotFree('debian.qcow2', 'deleted', folders)?.words).toContain('on another host (/mnt/san/vms/vm0, /mnt/san/vms/vm1 and 7 more)');
    expect(whyNotFree('debian.qcow2', 'deleted', folders.slice(0, 3))?.words).toContain('(/mnt/san/vms/vm0, /mnt/san/vms/vm1, /mnt/san/vms/vm2)');
  });
});
