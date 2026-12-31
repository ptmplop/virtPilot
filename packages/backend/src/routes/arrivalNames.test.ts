import { describe, it, expect } from 'vitest';
import { isoFilename } from './isos.js';
import { templateFilename } from './templates.js';

describe('what a file that arrives is called', () => {
  it('gives an ISO the name of what is in its archive', () => {
    for (const name of ['debian.iso', 'debian.ISO', 'debian.iso.gz', 'debian.tar.gz', 'debian.iso.tgz', 'debian.gz', 'debian']) {
      expect(isoFilename(name)).toBe('debian.iso');
    }
    expect(isoFilename('debian-13.1.0-amd64-netinst.iso')).toBe('debian-13.1.0-amd64-netinst.iso');
  });

  it('gives a template a name that is listed', () => {
    expect(templateFilename('noble.img')).toBe('noble.img');
    expect(templateFilename('Rocky-9.QCOW2')).toBe('Rocky-9.qcow2');
    expect(templateFilename('disk.raw')).toBe('disk.raw.qcow2');
    expect(templateFilename('appliance')).toBe('appliance.qcow2');
  });

  it('keeps only the last part of a path, and refuses what is left if it is not a plain name', () => {
    expect(isoFilename('../../etc/cron.d/x')).toBe('x.iso');
    expect(templateFilename('/etc/passwd')).toBe('passwd.qcow2');
    for (const name of ['', '.hidden', 'two words', 'a;b', '-rf']) {
      expect(() => isoFilename(name)).toThrow();
      expect(() => templateFilename(name)).toThrow();
    }
  });
});
