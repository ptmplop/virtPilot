import { describe, it, expect } from 'vitest';
import { HttpError } from '../lib/httpError.js';
import { assertMemoryNotSaved, isNoSuchVm, parseDomainLists, parseDomInfo, saysNoSuchVm } from './domain.js';
import { NetworkError } from './networkService.js';

describe('saysNoSuchVm', () => {
  it('knows what virsh prints for a VM it has no record of', () => {
    expect(saysNoSuchVm("error: failed to get domain 'web-01'\n")).toBe(true);
    expect(saysNoSuchVm("\nerror: failed to get domain 'web-01'\nerror: Domain not found: no domain with matching name 'web-01'\n")).toBe(true);
  });

  it('never reads a libvirt that can\'t say as a VM that has gone', () => {
    expect(saysNoSuchVm('')).toBe(false);
    expect(saysNoSuchVm("error: failed to connect to the hypervisor\nerror: Failed to connect socket to '/run/libvirt/libvirt-sock': No such file or directory\n")).toBe(false);
    expect(saysNoSuchVm("error: failed to get domain 'web-01'\nerror: End of file while reading data: Input/output error\n")).toBe(false);
    expect(saysNoSuchVm('error: Disconnected from qemu:///system due to end of file')).toBe(false);
  });
});

describe('isNoSuchVm', () => {
  it('goes by what virsh printed, and a timeout printed nothing', () => {
    expect(isNoSuchVm({ stderr: "error: failed to get domain 'web-01'" })).toBe(true);
    expect(isNoSuchVm({ killed: true, stderr: '' })).toBe(false);
    expect(isNoSuchVm(new Error('libvirt could not list the NICs of web-01'))).toBe(false);
    expect(isNoSuchVm(new NetworkError('There is no VM web-01.', 404))).toBe(true);
    expect(isNoSuchVm(new HttpError(503, 'The storage is away.'))).toBe(false);
  });
});

describe('parseDomainLists', () => {
  const table = (...rows: string[]) => [' Id   Name   State', '------------------', ...rows].join('\n');

  it('joins the two listings, running or not', () => {
    expect(parseDomainLists(table(' 2    db-01          running', ' -    build-runner   shut off', ' 5    held           paused'),
      '061280f2-abab-454b-b016-b02d42778de2 db-01\n111-222 build-runner\n333-444 held')).toEqual([
      { id: '061280f2-abab-454b-b016-b02d42778de2', name: 'db-01', status: 'running' },
      { id: '111-222', name: 'build-runner', status: 'stopped' },
      { id: '333-444', name: 'held', status: 'paused' },
    ]);
  });

  it('keeps names with spaces, however many, apart', () => {
    expect(parseDomainLists(table(' -    lab      shut off', ' -    lab  a   shut off', ' 7    lab  b   running', ' -    one two  shut off'),
      'u1 lab\nu2 lab  a\nu3 lab  b\nu4 one two')).toEqual([
      { id: 'u1', name: 'lab', status: 'stopped' },
      { id: 'u2', name: 'lab  a', status: 'stopped' },
      { id: 'u3', name: 'lab  b', status: 'running' },
      { id: 'u4', name: 'one two', status: 'stopped' },
    ]);
  });

  it('has nothing to say of a host with no VMs, whose second listing prints nothing', () => {
    expect(parseDomainLists(table(), null)).toEqual([]);
  });

  it('throws where a listing failed or the two don\'t add up, as a VM dropped here would pass a guard', () => {
    expect(() => parseDomainLists(null, 'u1 db-01')).toThrow('could not list');
    expect(() => parseDomainLists(table(' 2    db-01   running'), null)).toThrow('could not list');
    expect(() => parseDomainLists(table(' 2    db-01   running', ' -    b       shut off'), 'u1 db-01')).toThrow('could not list');
  });

  it('calls a state it doesn\'t know unknown, which counts as not stopped', () => {
    expect(parseDomainLists(table(' 3    a   in shutdown', ' 4    b   pmsuspended'), 'u1 a\nu2 b').map((v) => v.status)).toEqual(['unknown', 'unknown']);
  });
});

describe('parseDomInfo', () => {
  const info = `Id:             12
Name:           web-01
UUID:           061280f2-abab-454b-b016-b02d42778de2
OS Type:        hvm
State:          running
CPU(s):         2
CPU time:       41.9s
Max memory:     2097152 KiB
Used memory:    2097152 KiB
Persistent:     yes
Autostart:      enable
Managed save:   no
`;

  it('reads what virsh prints for a VM', () => {
    expect(parseDomInfo(info)).toEqual({ id: '061280f2-abab-454b-b016-b02d42778de2', name: 'web-01', status: 'running', cpus: 2, memoryMb: 2048, autostart: true });
  });

  it('knows a VM that was stopped with its memory saved, whose disks have to stay as they are', () => {
    const saved = parseDomInfo(info.replace('running', 'shut off').replace('Managed save:   no', 'Managed save:   yes'));
    expect(saved).toMatchObject({ status: 'stopped', memorySaved: true });
    expect(() => assertMemoryNotSaved(saved)).toThrow('Start it and shut it down first');
    expect(() => assertMemoryNotSaved(parseDomInfo(info))).not.toThrow();
  });
});
