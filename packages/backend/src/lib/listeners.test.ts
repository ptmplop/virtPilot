import { describe, expect, it } from 'vitest';
import { hostListensOn, parseListeners } from './listeners.js';

const TCP = parseListeners(`LISTEN 0      1          127.0.0.1:5911  0.0.0.0:*
LISTEN 0      4096   127.0.0.53%lo:53    0.0.0.0:*
LISTEN 0      32          10.0.1.1:53    0.0.0.0:*
LISTEN 0      4096         0.0.0.0:22    0.0.0.0:*
LISTEN 0      511                *:3001        *:*
LISTEN 0      64      203.0.113.77:8443  0.0.0.0:*
LISTEN 0      64              [::]:2049     [::]:*
LISTEN 0      64             [::1]:631      [::]:*
`);
const UDP = parseListeners(`UNCONN 0      0         0.0.0.0%vp0:67    0.0.0.0:*
UNCONN 0      0             0.0.0.0:4789  0.0.0.0:*
`);
const uplink = { iface: 'eth0', addresses: ['203.0.113.77'] };

describe('hostListensOn', () => {
  it('finds what the host serves to the outside', () => {
    expect(hostListensOn(TCP, 22, uplink)).toBe(true);
    expect(hostListensOn(TCP, 3001, uplink)).toBe(true);
    expect(hostListensOn(TCP, 2049, uplink)).toBe(true);
    expect(hostListensOn(TCP, 8443, uplink)).toBe(true);
    expect(hostListensOn(UDP, 4789, uplink)).toBe(true);
  });

  it('leaves out what is for the host alone, or for its guests', () => {
    expect(hostListensOn(TCP, 5911, uplink)).toBe(false);
    expect(hostListensOn(TCP, 53, uplink)).toBe(false);
    expect(hostListensOn(TCP, 631, uplink)).toBe(false);
    expect(hostListensOn(UDP, 67, uplink)).toBe(false);
  });

  it('has nothing on a port nobody listens on', () => {
    expect(hostListensOn(TCP, 8080, uplink)).toBe(false);
    expect(hostListensOn([], 22, uplink)).toBe(false);
  });

  it('assumes the worst when it is not known which interface is the uplink', () => {
    expect(hostListensOn(UDP, 67, { iface: null, addresses: [] })).toBe(true);
  });
});
