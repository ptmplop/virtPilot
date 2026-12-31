import { describe, it, expect } from 'vitest';
import { explainStorageFailure } from './storageErrors.js';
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
