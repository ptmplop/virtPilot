import { Router, type Request } from 'express';
import { config } from '../config.js';
import { badRequest, sendFailure } from '../lib/httpError.js';
import { isAllowlistEntry, isIpAllowed, plainIp } from '../lib/ipAllowlist.js';
import { getUserSettings, MAX_LOGS, MAX_RETENTION_DAYS, MIN_LOGS, saveUserSettings, type SettingsUpdate, type UserSettings } from '../services/userSettingsService.js';
import { kvmAvailable } from '../services/xmlBuilder.js';
import { logged } from '../middleware/logged.js';

export const settingsRouter = Router();

/** What the page gets of them, field by field: the whole record has the secrets for two-factor codes in it. */
const shown = (user: UserSettings, req: Request) => ({
  // The address this request came from, as the IP allowlist sees it — so the page
  // can say "you are connecting from …" before anyone edits the list.
  clientIp: plainIp(req.ip),
  storageRoot: config.storageRoot,
  templatesDir: config.templatesDir,
  isosDir: config.isosDir,
  vmsDir: config.vmsDir,
  defaultBridge: config.defaultBridge,
  libvirtUri: config.libvirtUri,
  kvmAvailable: kvmAvailable(),
  backupRoot: config.backupRoot,
  maxLogs: user.maxLogs,
  ipWhitelist: user.ipWhitelist,
  totpEnabled: user.totpEnabled,
  backup: user.backup,
  templateSetDismissed: user.templateSetDismissed,
});

settingsRouter.get('/', async (req, res) => {
  try {
    res.json({ settings: shown(await getUserSettings(), req) });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function whole(v: unknown, low: number, high: number, what: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < low || v > high) throw badRequest(`${what} must be a whole number from ${low} to ${high}.`);
  return v;
}

function flag(v: unknown, what: string): boolean {
  if (typeof v !== 'boolean') throw badRequest(`${what} must be true or false.`);
  return v;
}

function allowlist(v: unknown, clientIp: string | undefined): string[] {
  if (!Array.isArray(v) || v.some((entry) => typeof entry !== 'string')) throw badRequest('ipWhitelist must be a list of addresses.');
  const list = [...new Set((v as string[]).map((entry) => entry.trim()))];
  const bad = list.filter((entry) => !isAllowlistEntry(entry));
  if (bad.length > 0) throw badRequest(`Not an IP address or range: ${bad.slice(0, 5).map((entry) => `"${entry.slice(0, 60)}"`).join(', ')}. Nothing was changed.`);
  // The very next request would be refused, and the one that could put it right with it.
  if (!isIpAllowed(clientIp, list)) {
    throw badRequest(`Refusing to apply allowlist that excludes your own IP (${plainIp(clientIp)}). Add it to the list first or empty the list to disable IP filtering.`);
  }
  return list;
}

/** What was set to what. Not that somebody closed the starter templates' card. */
function changed(req: Request) {
  const { maxLogs, ipWhitelist, backup } = (req.body ?? {}) as { maxLogs?: number; ipWhitelist?: string[]; backup?: { retentionDays?: number; compression?: boolean } };
  const said = [
    maxLogs !== undefined && `Log entries kept: ${maxLogs}`,
    ipWhitelist !== undefined && `IP allowlist: ${ipWhitelist.join(', ') || 'none, any address can sign in'}`,
    backup?.retentionDays !== undefined && `Days backups are kept: ${backup.retentionDays || 'for good'}`,
    backup?.compression !== undefined && `Backups compressed: ${backup.compression ? 'yes' : 'no'}`,
  ].filter(Boolean);
  return said.length > 0 ? { subject: 'settings', output: said.join('\n') } : null;
}

settingsRouter.put('/', logged('settings.update', changed), async (req, res) => {
  try {
    if (!isObject(req.body)) throw badRequest('Settings must be an object.');
    const { maxLogs, ipWhitelist, backup, templateSetDismissed } = req.body;
    const updates: SettingsUpdate = {};
    if (maxLogs !== undefined) updates.maxLogs = whole(maxLogs, MIN_LOGS, MAX_LOGS, 'maxLogs');
    if (ipWhitelist !== undefined) updates.ipWhitelist = allowlist(ipWhitelist, req.ip);
    if (backup !== undefined) {
      if (!isObject(backup)) throw badRequest('backup must be an object.');
      updates.backup = {
        ...(backup.retentionDays === undefined ? {} : { retentionDays: whole(backup.retentionDays, 0, MAX_RETENTION_DAYS, 'retentionDays') }),
        ...(backup.compression === undefined ? {} : { compression: flag(backup.compression, 'compression') }),
      };
    }
    if (templateSetDismissed !== undefined) updates.templateSetDismissed = flag(templateSetDismissed, 'templateSetDismissed');
    res.json({ settings: shown(await saveUserSettings(updates), req) });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});
