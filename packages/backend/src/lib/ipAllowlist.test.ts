import { describe, expect, it } from 'vitest';
import { isAllowlistEntry, isIpAllowed, plainIp } from './ipAllowlist.js';

describe('isIpAllowed', () => {
  it('lets everybody in with an empty list', () => {
    expect(isIpAllowed('203.0.113.9', [])).toBe(true);
    expect(isIpAllowed(undefined, [])).toBe(true);
  });

  it('knows single addresses and ranges', () => {
    expect(isIpAllowed('203.0.113.9', ['203.0.113.9'])).toBe(true);
    expect(isIpAllowed('203.0.113.10', ['203.0.113.9'])).toBe(false);
    expect(isIpAllowed('10.4.255.1', ['10.4.0.0/16'])).toBe(true);
    expect(isIpAllowed('10.5.0.1', ['10.4.0.0/16'])).toBe(false);
    expect(isIpAllowed('203.0.113.9', ['0.0.0.0/0'])).toBe(true);
    // The rest of a range's address counts for nothing.
    expect(isIpAllowed('192.168.1.200', ['192.168.1.77/24'])).toBe(true);
  });

  // Accepted in Settings until 2.18.0, and matched nobody.
  it('knows IPv6 ranges, and an address however it is written', () => {
    expect(isIpAllowed('2001:db8:1:2::5', ['2001:db8:1:2::/64'])).toBe(true);
    expect(isIpAllowed('2001:db8:1:3::5', ['2001:db8:1:2::/64'])).toBe(false);
    expect(isIpAllowed('2001:db8::a', ['2001:0DB8:0000::000A'])).toBe(true);
    expect(isIpAllowed('fe80::1%eth0', ['fe80::/10'])).toBe(true);
  });

  it('keeps the two kinds apart, bar an IPv4 client on a socket for both', () => {
    expect(isIpAllowed('::ffff:10.4.0.9', ['10.4.0.0/16'])).toBe(true);
    expect(isIpAllowed('2001:db8::1', ['0.0.0.0/0'])).toBe(false);
    expect(isIpAllowed('10.4.0.9', ['::/0'])).toBe(false);
    expect(isIpAllowed('10.4.0.9', ['::ffff:10.4.0.9'])).toBe(true);
    expect(isIpAllowed('10.4.0.9', ['::ffff:10.4.0.0/112'])).toBe(true);
    expect(isIpAllowed('10.5.0.9', ['::ffff:10.4.0.0/112'])).toBe(false);
  });

  it('lets nobody in by an entry it can\'t read, nor one with no address', () => {
    expect(isIpAllowed('10.4.0.9', ['office', '10.4.0.0/33', ''])).toBe(false);
    expect(isIpAllowed(undefined, ['10.4.0.0/16'])).toBe(false);
    expect(isIpAllowed('unknown', ['0.0.0.0/0'])).toBe(false);
  });
});

describe('isAllowlistEntry', () => {
  it('takes addresses and ranges', () => {
    for (const entry of ['10.0.0.1', '10.0.0.0/8', '0.0.0.0/0', '::1', '2001:db8::/32', '::ffff:10.0.0.1']) expect(isAllowlistEntry(entry)).toBe(true);
  });
  it('takes nothing else', () => {
    for (const entry of ['', 'office', '10.0.0', '10.0.0.256', '10.0.0.0/33', '10.0.0.0/', '10.0.0.0/8/8', '10.0.0.0/-1', '2001:db8::/129', '2001:db8:::1', 'fe80::1%eth0', ' 10.0.0.1']) {
      expect(isAllowlistEntry(entry)).toBe(false);
    }
  });
});

describe('plainIp', () => {
  it('unwraps a mapped IPv4 address and nothing more', () => {
    expect(plainIp('::ffff:10.0.0.1')).toBe('10.0.0.1');
    expect(plainIp('2001:db8::1')).toBe('2001:db8::1');
    expect(plainIp(undefined)).toBeUndefined();
  });
});
