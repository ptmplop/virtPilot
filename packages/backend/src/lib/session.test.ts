import { afterEach, describe, expect, it } from 'vitest';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { isSession, sessionToken } from './session.js';

const auth = config as { authPasswordHash: string; envChangedAt: number };
const before = { ...auth };
afterEach(() => { Object.assign(auth, before); });
const read = (token: string) => jwt.verify(token, config.jwtSecret) as jwt.JwtPayload;

describe('sessions', () => {
  it('last until the password is another one', () => {
    auth.authPasswordHash = 'scrypt$one';
    const session = read(sessionToken());
    expect(isSession(session)).toBe(true);
    auth.authPasswordHash = 'scrypt$two';
    expect(isSession(session)).toBe(false);
    expect(isSession(read(sessionToken()))).toBe(true);
  });
  it('outlive the first sign-in with a password kept as plain text, which turns it into a hash', () => {
    auth.authPasswordHash = '';
    const session = read(sessionToken());
    auth.authPasswordHash = 'scrypt$one';
    expect(isSession(session)).toBe(true);
  });
  it('from before they carried a mark still count, until the file with the password is changed', () => {
    auth.authPasswordHash = 'scrypt$one';
    auth.envChangedAt = 1_000.5;
    expect(isSession({ typ: 'session', iat: 1_001 })).toBe(true);
    expect(isSession({ typ: 'session', iat: 1_000 })).toBe(false);
  });
  it('are not a download ticket, nor what lies between password and code', () => {
    expect(isSession({ scope: 'disk-download' })).toBe(false);
    expect(isSession({ pending2fa: true })).toBe(false);
    expect(isSession({})).toBe(false);
  });
  it('are told apart, so logging one out leaves the others', () => {
    expect(sessionToken()).not.toBe(sessionToken());
  });
});
