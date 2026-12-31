// The token a signed-in browser holds. Other tokens signed with the same secret (a disk download's
// ticket, which rides in a URL, or the one between password and 2FA code) must not pass for one.

import { createHmac, randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';

/**
 * Says which password a session was signed in with, so that setting another one signs everybody
 * out: whoever learned the old one had up to 24 hours left (before 2.18.0). None with a password
 * still kept as plain text, as the first sign-in with it is what turns it into a hash.
 */
const passwordMark = (): string | undefined =>
  config.authPasswordHash ? createHmac('sha256', config.jwtSecret).update(config.authPasswordHash).digest('base64url').slice(0, 22) : undefined;

/** Each has an id: without one, two made in the same second are the same token, and logging one out ended both. */
export function sessionToken(): string {
  return jwt.sign({ typ: 'session', pw: passwordMark() }, config.jwtSecret, { expiresIn: '24h', jwtid: randomUUID() });
}

/**
 * One without a mark is from before 2.18.0, such as the browser's that is watching that upgrade. It
 * counts until .env, which holds the password, is changed.
 */
export function isSession(payload: jwt.JwtPayload): boolean {
  if (payload.typ !== 'session') return false;
  return payload.pw === undefined ? (payload.iat ?? 0) >= config.envChangedAt : payload.pw === passwordMark();
}
