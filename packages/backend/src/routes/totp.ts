import { Router } from 'express';
import QRCode from 'qrcode';
import { badRequest, conflict, sendFailure } from '../lib/httpError.js';
import { generateSecret, verifyTotp, totpUri } from '../lib/totp.js';
import { logged } from '../middleware/logged.js';
import { requireCode } from '../middleware/stepUp.js';
import { getUserSettings, saveUserSettings } from '../services/userSettingsService.js';

export const totpRouter = Router();

const codeIn = (body: unknown): string => {
  const code = (body as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' || typeof code === 'number' ? String(code).trim() : '';
};

// Generate a new TOTP secret and return the QR code data URL.
// Stores it as a pending secret until the user confirms with a valid code.
totpRouter.post('/setup', async (_req, res) => {
  try {
    // Or whoever has a session could put an authenticator of their own in its place.
    if ((await getUserSettings()).totpEnabled) throw conflict('Two-factor authentication is on already. Remove it first to set up another authenticator.');
    const secret = generateSecret();
    await saveUserSettings({ totpPendingSecret: secret });
    const uri = totpUri(secret);
    const qrCodeDataUrl = await QRCode.toDataURL(uri);
    res.json({ secret, qrCodeDataUrl });
  } catch (err) {
    sendFailure(res, err);
  }
});

// Confirm the pending secret with a valid TOTP code, activating 2FA.
totpRouter.post('/enable', logged('settings.2fa.on', () => ({ subject: 'settings' })), async (req, res) => {
  try {
    const code = codeIn(req.body);
    if (!code) throw badRequest('code is required');
    const settings = await getUserSettings();
    if (settings.totpEnabled) throw conflict('Two-factor authentication is on already.');
    if (!settings.totpPendingSecret) throw badRequest('No pending 2FA setup found - call /setup first');
    // 400, as the browser takes a 401 for a session that has ended.
    if (!verifyTotp(settings.totpPendingSecret, code)) throw badRequest('Invalid code');
    await saveUserSettings({
      totpEnabled: true,
      totpSecret: settings.totpPendingSecret,
      totpPendingSecret: undefined,
    });
    res.json({ totpEnabled: true });
  } catch (err) {
    sendFailure(res, err);
  }
});

// Disable 2FA and clear the stored secret. It takes a code, as signing in and upgrading do: a stolen
// session could otherwise switch the second factor off and then do both.
totpRouter.delete('/', logged('settings.2fa.off', () => ({ subject: 'settings' })), requireCode('remove two-factor authentication', (req) => codeIn(req.body)), async (_req, res) => {
  try {
    await saveUserSettings({
      totpEnabled: false,
      totpSecret: undefined,
      totpPendingSecret: undefined,
    });
    res.json({ totpEnabled: false });
  } catch (err) {
    sendFailure(res, err);
  }
});
