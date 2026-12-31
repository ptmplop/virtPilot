// A code from the authenticator on top of the session, while two-factor
// authentication is on: for what a stolen session must not be enough for.

import type { Request, RequestHandler } from 'express';
import { badRequest, sendFailure } from '../lib/httpError.js';
import { createRateLimiter } from '../lib/rateLimit.js';
import { verifyTotp } from '../lib/totp.js';
import { getUserSettings } from '../services/userSettingsService.js';

// Shared by everything that asks for a code, or each would be another set of guesses at the same one.
const attempts = createRateLimiter('step-up', {
  windowMs: 15 * 60_000,
  max: 10,
  blockMs: 15 * 60_000,
  message: 'Too many code attempts - try again later.',
});

/**
 * `read` finds the code in the request, and `purpose` is what it is asked for: "upgrade VirtPilot".
 * Refusals are a 400, as the browser takes a 401 for a session that has ended.
 */
export function requireCode(purpose: string, read: (req: Request) => unknown): RequestHandler {
  return async (req, res, next) => {
    try {
      const { totpEnabled, totpSecret } = await getUserSettings();
      // With a secret that can't be read any more there is no code to ask for.
      if (!totpEnabled || !totpSecret) return next();
      const given = read(req);
      const code = typeof given === 'string' || typeof given === 'number' ? String(given).replace(/\s/g, '') : '';
      if (!code) throw badRequest(`Enter a code from your authenticator to ${purpose}.`);
      attempts(req, res, () => {
        if (!verifyTotp(totpSecret, code)) return sendFailure(res, badRequest('Invalid authenticator code'));
        attempts.reset(attempts.keyFor(req));
        next();
      });
    } catch (err) {
      sendFailure(res, err);
    }
  };
}
