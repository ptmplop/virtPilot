import { describe, it, expect } from 'vitest';
import { closedInWords, explainStorageFailure, isKeptFromUs, isKeptOut, saysClosed } from './storageErrors.js';
import { failureOf } from './httpError.js';

// Each as libvirt 10.0 with QEMU 8.2 printed it.
const MISSING = "error: Failed to start domain 'web'\nerror: Cannot access storage file '/srv/vms/none.qcow2' (as uid:64055, gid:994): No such file or directory";
const NO_ISO = "error: Failed to start domain 'web'\nerror: Cannot access storage file '/srv/isos/none.iso': No such file or directory";
const LOCKED = 'error: internal error: process exited while connecting to monitor: 2026-12-30T17:36:08.734363Z qemu-system-x86_64: -blockdev {"node-name":"libvirt-2-format","read-only":false,"driver":"qcow2","file":"libvirt-2-storage","backing":null}: Failed to get "write" lock\nIs another process using the image [/srv/vms/a.qcow2]?';
const NO_TEMPLATE = "error: Cannot access backing file '/srv/templates/t.qcow2' of storage file '/srv/vms/disk.qcow2' (as uid:64055, gid:994): No such file or directory";

describe('explainStorageFailure', () => {
  it('names the file that is missing, the template under a disk included', () => {
    expect(explainStorageFailure(MISSING)).toBe('/srv/vms/none.qcow2 is not there, and this VM needs it.');
    expect(explainStorageFailure(NO_ISO)).toContain('/srv/isos/none.iso is not there');
    expect(explainStorageFailure(NO_TEMPLATE)).toContain('/srv/templates/t.qcow2 is not there');
  });

  it('says who is not allowed, and that something else has it', () => {
    expect(explainStorageFailure(MISSING.replace('No such file or directory', 'Permission denied'))).toContain('libvirt-qemu');
    expect(explainStorageFailure(LOCKED)).toBe('/srv/vms/a.qcow2 is in use by something else: a copy of it that is still being made, or another VM.');
  });

  it('knows libvirt itself being kept out, as on an NFS share', () => {
    expect(explainStorageFailure("error: Failed to start domain 'web'\nerror: Unable to access /mnt/nas/vms/a b/disk.qcow2: Permission denied")).toMatch(/^VMs are not allowed to use \/mnt\/nas\/vms\/a b\/disk\.qcow2\. /);
  });

  it('says of a disk that qemu-img may not open that a running VM has it open, and not that no VM can have it', () => {
    const refused = (file: string, why: string) => `qemu-img: Could not open '${file}': Could not open '${file}': ${why}`;
    const DISK = '/var/lib/libvirt/images/web.qcow2';
    expect(explainStorageFailure(refused(DISK, 'Permission denied'))).toBe(closedInWords(DISK));
    expect(closedInWords(DISK)).toMatch(/^\/var\/lib\/libvirt\/images\/web\.qcow2 is closed to libvirt-qemu, .* while the VM runs\./);
    // Where this service has folders of its own in place of the host's, a file is only missing to VirtPilot.
    expect(explainStorageFailure(refused('/tmp/web.qcow2', 'No such file or directory'))).toMatch(/^VirtPilot can't work on \/tmp\/web\.qcow2, as its service is kept out of/);
    expect(explainStorageFailure(refused('/srv/web.qcow2', 'No such file or directory'))).toContain('/srv/web.qcow2 is not there');
    // libvirt looks at the real ones.
    expect(explainStorageFailure(NO_ISO.replace('/srv/isos', '/tmp'))).toContain('/tmp/none.iso is not there');
  });

  it('passes on a reason it has no words for', () => {
    expect(explainStorageFailure("qemu-img: Could not open '/a.qcow2': Could not open '/a.qcow2': Input/output error")).toBe('/a.qcow2 could not be opened: Input/output error.');
  });

  it('leaves everything else alone', () => {
    expect(explainStorageFailure('error: Requested operation is not valid: network vp0 is not active')).toBeNull();
  });

  it('is a conflict to whoever asked, not a fault', () => {
    expect(failureOf(Object.assign(new Error('Command failed: virsh start web'), { cmd: 'virsh start web', stderr: MISSING }))).toEqual({
      status: 409, error: '/srv/vms/none.qcow2 is not there, and this VM needs it.',
    });
  });
});

describe('being kept from looking at a file', () => {
  it('is not the same as finding nothing', () => {
    expect(isKeptOut('/srv/a.qcow2', 'EACCES')).toBe(true);
    expect(isKeptOut('/srv/a.qcow2', 'ENOENT')).toBe(false);
    expect(isKeptOut('/home/kim/a.qcow2', 'ENOENT')).toBe(true);
    expect(isKeptOut('/srv/a.qcow2', 'EIO')).toBe(false);
    expect(saysClosed('/srv/a.qcow2', "Could not open '/srv/a.qcow2': No such file or directory")).toBe(false);
    expect(saysClosed('/var/tmp/a.qcow2', "Could not open '/var/tmp/a.qcow2': No such file or directory")).toBe(true);
  });

  it('is what the unit of this service does in these places, and nowhere that only looks like them', () => {
    for (const file of ['/home/kim/a.iso', '/root/a.iso', '/run/user/1000/a.iso', '/tmp/a.iso', '/var/tmp/x/a.iso']) expect(isKeptFromUs(file)).toBe(true);
    for (const file of ['/srv/home/a.iso', '/homes/a.iso', '/var/lib/a.iso', '/mnt/tmp/a.iso', '/rootfs/a.iso', '/run/a.iso']) expect(isKeptFromUs(file)).toBe(false);
  });
});
