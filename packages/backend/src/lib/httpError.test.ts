import { describe, expect, it } from 'vitest';
import type { Response } from 'express';
import { conflict, failureForLog, failureOf, HttpError, ifClosed, ImageClosed, notFound, sendFailure, StorageAway, UnlessAnyway } from './httpError.js';
import { validateFilename } from './validate.js';

// What execFile rejects with: the message starts with the whole command line.
const ran = (cmd: string, stderr: string, extra: object = {}) =>
  Object.assign(new Error(`Command failed: ${cmd}\n${stderr}`), { cmd, stderr, code: 1, killed: false, ...extra });
const virsh = (args: string, stderr: string) => ran(`virsh -c qemu:///system ${args}`, stderr);

describe('failureOf', () => {
  it('keeps a refusal as worded, with its status', () => {
    expect(failureOf(conflict('That name is taken.'))).toEqual({ status: 409, error: 'That name is taken.' });
    expect(failureOf(notFound('Snapshot not found'))).toEqual({ status: 404, error: 'Snapshot not found' });
    expect(failureOf(new HttpError(503, '"SAN" is not mounted'))).toEqual({ status: 503, error: '"SAN" is not mounted' });
  });

  it('takes a status any other typed error carries, and no nonsense one', () => {
    expect(failureOf(Object.assign(new Error('taken'), { status: 409 }))).toEqual({ status: 409, error: 'taken' });
    expect(failureOf(Object.assign(new Error('odd'), { status: 200 })).status).toBe(500);
  });

  it('says which database SQLite means, and what to do about a damaged one', () => {
    const sqlite = (code: string, message: string) => Object.assign(new Error(message), { code });
    const damaged = failureOf(sqlite('SQLITE_NOTADB', 'file is not a database'));
    expect(damaged.status).toBe(500);
    expect(damaged.error).toMatch(/^VirtPilot's own database, virtpilot\.db, can't be used: file is not a database\. To begin a new one, move/);
    expect(failureOf(sqlite('SQLITE_CORRUPT_INDEX', 'database disk image is malformed')).error).toContain('To begin a new one');
    expect(failureOf(sqlite('SQLITE_CANTOPEN', 'unable to open database file')).error)
      .toBe("VirtPilot's own database, virtpilot.db, can't be used: unable to open database file.");
    expect(failureOf(sqlite('SQLITE_FULL', 'database or disk is full')).status).toBe(507);
  });

  it('calls bad input bad input', () => {
    let thrown: unknown;
    try { validateFilename('../x'); } catch (err) { thrown = err; }
    expect(failureOf(thrown).status).toBe(400);
  });

  it('says what libvirt found wrong with the request, not how it was asked', () => {
    expect(failureOf(virsh('start x', "error: failed to get domain 'x'"))).toEqual({ status: 404, error: 'VM not found' });
    expect(failureOf(virsh('start x', 'error: Domain is already active'))).toEqual({ status: 409, error: 'The VM is already running.' });
    expect(failureOf(virsh('shutdown x', 'error: Failed to shutdown domain \'x\'\nerror: Requested operation is not valid: domain is not running')))
      .toEqual({ status: 409, error: 'The VM is not running.' });
    expect(failureOf(virsh('define x.xml', "error: Failed to define domain from x.xml\nerror: operation failed: domain 'web' already exists with uuid 6b427ce8-9df5-44aa-9807-4cd46f951efe")))
      .toEqual({ status: 409, error: 'A VM with that name already exists.' });
    expect(failureOf(virsh('detach-interface x', 'error: No interface with MAC address 52:54:00:00:00:01 was found')).status).toBe(404);
    expect(failureOf(virsh('change-media x sdb --eject', "error: The disk device 'sdb' doesn't have media")).status).toBe(409);
    expect(failureOf(virsh('blockjob x vda --pivot', 'error: Timed out during operation: cannot acquire state change lock (held by monitor=remoteDispatchConnectGetAllDomainStats)')))
      .toEqual({ status: 409, error: 'libvirt is still busy with something else this VM was asked to do. Try again in a moment.' });
    const aio = failureOf(virsh('start x', `error: Failed to start domain 'web-02'
error: internal error: process exited while connecting to monitor: 2027-01-01T06:54:20.610590Z qemu-system-x86_64: -blockdev {"driver":"file","filename":"/srv/t/debian-13.qcow2","aio":"native"}: Unable to use native AIO: failed to create linux AIO context: Resource temporarily unavailable`));
    expect(aio.status).toBe(409);
    expect(aio.error).toMatch(/no other VM can start\. Raise it: sudo sysctl -w fs\.aio-max-nr=1048576$/);
  });

  it('never repeats a command line', () => {
    const { status, error } = failureOf(virsh('attach-disk 1234 --source /var/lib/x', 'error: Failed to attach disk\nerror: unsupported configuration: no'));
    expect(status).toBe(500);
    expect(error).not.toMatch(/virsh|--source|Command failed/);
    expect(error).toMatch(/unsupported configuration: no/);
    expect(failureOf(ran('sudo -n -u libvirt-qemu /usr/bin/qemu-img resize x', "qemu-img: Could not open 'x': gone")).error).toBe("Could not open 'x': gone");
  });

  it('takes what little a tool said elsewhere, and says so if that is nothing', () => {
    expect(failureOf(ran('virsh -c qemu:///system blockcommit x vdb --wait', '', { stdout: '\nCommit failed' })).error).toBe('Commit failed');
    expect(failureOf(ran('virsh -c qemu:///system blockcommit x vdb --wait', '')).error).toBe('It failed without saying why.');
  });

  it('says a tool was given up on, and which', () => {
    expect(failureOf(ran('virsh -c qemu:///system start x', '', { killed: true, code: null })).error).toBe('libvirt did not finish in time.');
    expect(failureOf(ran('sudo -n -u libvirt-qemu /usr/bin/qemu-img convert', '', { killed: true, code: null })).error).toBe('qemu-img did not finish in time.');
  });

  it('puts a full or read-only disk in words', () => {
    const full = Object.assign(new Error("ENOSPC: no space left on device, write"), { code: 'ENOSPC', path: '/mnt/san/x' });
    expect(failureOf(full)).toEqual({ status: 507, error: 'There is no space left on the disk that holds /mnt/san/x.' });
    expect(failureOf(ran('sudo -n -u libvirt-qemu /usr/bin/qemu-img convert a b', 'qemu-img: error while writing at byte 1646264320: No space left on device')))
      .toEqual({ status: 507, error: 'There is no space left on the disk it was being written to.' });
    expect(failureOf(new Error('The backup job failed: No space left on device.')).status).toBe(507);
    const ro = Object.assign(new Error("EROFS: read-only file system, open '/mnt/san/x'"), { code: 'EROFS', path: '/mnt/san/x' });
    expect(failureOf(ro).error).toBe('/mnt/san/x is on a read-only file system.');
  });

  it('drops the "Error:" a plain failure starts with', () => {
    expect(failureOf(new Error('No qcow2 disks found'))).toEqual({ status: 500, error: 'No qcow2 disks found' });
    expect(failureOf('Error: odd')).toEqual({ status: 500, error: 'odd' });
  });
});

describe('sendFailure', () => {
  const answerTo = (err: unknown) => {
    const answer: { status?: number; body?: unknown } = {};
    const res = { status: (status: number) => (answer.status = status, res), json: (body: unknown) => (answer.body = body, res) };
    sendFailure(res as unknown as Response, err);
    return answer;
  };

  it('marks storage that is away, and no other 503: only what is on it can be forgotten', () => {
    expect(answerTo(new StorageAway('"SAN" is not mounted.'))).toEqual({ status: 503, body: { error: '"SAN" is not mounted.', storageAway: true } });
    expect(answerTo(new HttpError(503, 'libvirt is not answering.'))).toEqual({ status: 503, body: { error: 'libvirt is not answering.' } });
  });

  it('marks a refusal that can be overruled, and no other 409', () => {
    expect(answerTo(new UnlessAnyway('A disk may need it.'))).toEqual({ status: 409, body: { error: 'A disk may need it.', anyway: true } });
    expect(answerTo(conflict('A VM needs it.'))).toEqual({ status: 409, body: { error: 'A VM needs it.' } });
  });
});

describe('failureForLog', () => {
  const failed = virsh('attach-disk 1234 vdb', 'error: Failed to attach disk\nerror: unsupported configuration: no');

  it('has the same words, and under them the command and all it said', () => {
    expect(failureForLog(failed)).toBe(`${failureOf(failed).error}\n\n$ virsh -c qemu:///system attach-disk 1234 vdb\nerror: Failed to attach disk\nerror: unsupported configuration: no`);
  });

  it('keeps the command under a refusal worded somewhere else', () => {
    const said = failureForLog(conflict('The VM is busy.', failed));
    expect(said).toMatch(/^The VM is busy\.\n\n\$ virsh /);
  });

  it('is the words alone where nothing was run', () => {
    expect(failureForLog(conflict('That name is taken.'))).toBe('That name is taken.');
  });
});

describe('an image that is closed to VirtPilot', () => {
  const why = ran('sudo -n -u libvirt-qemu /usr/bin/qemu-img info /srv/a.qcow2', "qemu-img: Could not open '/srv/a.qcow2': Could not open '/srv/a.qcow2': Permission denied");
  const closed = new ImageClosed('/srv/a.qcow2', why);

  it('is a refusal in words, with the command only in the log', () => {
    const { status, error } = failureOf(closed);
    expect(status).toBe(409);
    expect(error).toMatch(/^\/srv\/a\.qcow2 is closed to libvirt-qemu/);
    expect(error).not.toContain('qemu-img');
    expect(failureForLog(closed)).toContain('$ sudo -n -u libvirt-qemu /usr/bin/qemu-img info /srv/a.qcow2');
  });

  it('is never taken for one that is gone', () => {
    expect(closed).not.toBeInstanceOf(HttpError);
  });

  it('is passed over by what can do without looking, and nothing else is', () => {
    expect(ifClosed('unknown')(closed)).toBe('unknown');
    const gone = conflict('The disk image /srv/a.qcow2 is not there.');
    expect(() => ifClosed('unknown')(gone)).toThrow(gone);
  });
});
