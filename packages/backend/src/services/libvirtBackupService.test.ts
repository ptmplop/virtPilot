import { describe, it, expect } from 'vitest';
import { bytesChanged, checkpointNameFor, hasJob, isVirtpilotCheckpoint, whyNotCopied } from './libvirtBackupService.js';

// As virsh 10.0 prints them.
const COMPLETED = `Job type:         Completed
Operation:        Backup
Time elapsed:     1022         ms
File processed:   200.000 MiB
File remaining:   0.000 B
File total:       200.000 MiB
`;
const CANCELLED = `Job type:         Cancelled
Operation:        Backup
Time elapsed:     3017         ms
Error message:    Operation canceled
`;
const FAILED = `Job type:         Failed
Operation:        Backup
Time elapsed:     812          ms
Error message:    No space left on device
`;

describe('hasJob', () => {
  it('knows a job from none', () => {
    expect(hasJob('Job type:         Unbounded\nOperation:        Backup\n')).toBe(true);
    expect(hasJob('Job type:         None\n')).toBe(false);
    expect(hasJob('')).toBe(false);
  });
});

describe('whyNotCopied', () => {
  it('is happy with a job that got to its end, and nothing else', () => {
    expect(whyNotCopied(COMPLETED)).toBeNull();
    expect(whyNotCopied(CANCELLED)).toBe('The backup job was cancelled before it was done.');
    expect(whyNotCopied(FAILED)).toBe('The backup job failed: No space left on device.');
  });

  it('takes neither silence nor another job\'s end for a good backup', () => {
    const unsure = 'libvirt can no longer say whether the backup job got to its end.';
    expect(whyNotCopied('Job type:         None\n')).toBe(unsure);
    expect(whyNotCopied('')).toBe(unsure);
    expect(whyNotCopied(COMPLETED.replace('Backup', 'Snapshot'))).toBe(unsure);
  });
});

describe('checkpointNameFor', () => {
  it('gives a backup\'s checkpoint a name that shows whose it is', () => {
    expect(checkpointNameFor('20260504T131415Z-abc123')).toBe('vpbk-20260504T131415Z-abc123');
    expect(isVirtpilotCheckpoint('vpbk-20260504T131415Z-abc123')).toBe(true);
    expect(isVirtpilotCheckpoint('somebody-elses')).toBe(false);
  });
});

describe('bytesChanged', () => {
  // virsh checkpoint-dumpxml --size --no-domain, libvirt 10.0.
  const xml = `<domaincheckpoint>
  <name>vpbk-20261230T192403Z-29df6b</name>
  <creationTime>1798658644</creationTime>
  <disks>
    <disk name='vda' checkpoint='bitmap' bitmap='vpbk-20261230T192403Z-29df6b' size='18677760'/>
    <disk name='vdb' checkpoint='bitmap' bitmap='vpbk-20261230T192403Z-29df6b' size='262144'/>
    <disk name='sda' checkpoint='no'/>
  </disks>
</domaincheckpoint>`;

  it('adds up the disks that are asked about', () => {
    expect(bytesChanged(xml, ['vda', 'vdb'])).toBe(18_939_904);
    expect(bytesChanged(xml, ['vdb'])).toBe(262_144);
  });

  it('takes one libvirt gives no size for as nothing', () => {
    expect(bytesChanged(xml, ['sda', 'vdz'])).toBe(0);
    expect(bytesChanged('', ['vda'])).toBe(0);
  });
});
