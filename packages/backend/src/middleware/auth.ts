import type { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { getUserSettings } from '../services/userSettingsService.js';
import { isIpAllowed, plainIp } from '../lib/ipAllowlist.js';
import { isSession } from '../lib/session.js';
import { isRevoked } from '../lib/tokenStore.js';

// Extract a bearer token from Authorization header. Query-string fallback was
// removed: tokens leak into proxy/CDN/journal logs and stick around in browser
// history. WebSocket auth uses Sec-WebSocket-Protocol instead (see index.ts).
function extractBearer(req: Request): string | null {
  const header = req.headers['authorization'];
  if (header?.startsWith('Bearer ')) return header.slice(7);
  return null;
}

export async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const token = extractBearer(req);
  if (!token) {
    res.status(401).json({ error: 'Unauthorised' });
    return;
  }
  if (isRevoked(token)) {
    res.status(401).json({ error: 'Token revoked' });
    return;
  }
  let payload: jwt.JwtPayload;
  try {
    payload = jwt.verify(token, config.jwtSecret) as jwt.JwtPayload;
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' });
    return;
  }
  // Pending-2FA tokens are short-lived and only valid for /verify-totp; reject
  // them everywhere else even though they're signature-valid.
  if (payload.pending2fa) {
    res.status(401).json({ error: 'Two-factor verification required' });
    return;
  }
  if (!isSession(payload)) {
    res.status(401).json({ error: 'Unauthorised' });
    return;
  }
  let ipWhitelist: string[];
  try {
    ({ ipWhitelist } = await getUserSettings());
  } catch (err) {
    // Fail closed with a diagnosable status rather than letting the rejection
    // escape: Express 4 routes nothing from an async middleware, so an
    // unreadable settings file would hang every single API request instead of
    // answering. 503 (not 500) tells the operator this is a transient,
    // fixable server-side condition.
    console.error('[auth] Could not read user settings:', err instanceof Error ? err.message : err);
    res.status(503).json({ error: 'Server settings unavailable - check user-settings.json and the VirtPilot service log' });
    return;
  }
  if (!isIpAllowed(req.ip, ipWhitelist)) {
    res.status(403).json({ error: 'IP not allowed', clientIp: plainIp(req.ip) });
    return;
  }
  next();
}

export function verifyWsToken(token: string | null): boolean {
  if (!token) return false;
  if (isRevoked(token)) return false;
  try {
    const payload = jwt.verify(token, config.jwtSecret) as jwt.JwtPayload;
    return isSession(payload);
  } catch {
    return false;
  }
}
