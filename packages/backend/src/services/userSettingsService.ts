import fs from 'fs/promises';
import path from 'path';
import { config } from '../config.js';
import { replaceFile } from '../lib/jsonFile.js';
import { encryptSecret, decryptSecret } from '../lib/secretsCrypto.js';

export interface BackupSettings {
  retentionDays: number;
  compression: boolean;
}

export interface UserSettings {
  maxLogs: number;
  ipWhitelist: string[];
  totpEnabled: boolean;
  totpSecret?: string;
  totpPendingSecret?: string;
  backup: BackupSettings;
  templateSetDismissed: boolean;
  /**
   * Set when a totpSecret exists on disk but could not be decrypted (rotated
   * ENCRYPTION_KEY, truncated file). Derived at read time and never persisted.
   * totpEnabled stays as stored, so 2FA keeps failing closed instead of
   * silently switching itself off.
   */
  totpSecretUnreadable?: boolean;
}

export const MIN_LOGS = 10;
export const MAX_LOGS = 10_000;
export const MAX_RETENTION_DAYS = 3650;

const DEFAULT: UserSettings = {
  maxLogs: 500,
  ipWhitelist: [],
  totpEnabled: false,
  backup: { retentionDays: 7, compression: false },
  templateSetDismissed: false,
};

const settingsFile = () => path.join(config.storageRoot, 'user-settings.json');

// Reads and parses the settings file with the secrets still encrypted.
// Returns null only when the file is genuinely absent (first boot).
async function readStored(): Promise<Partial<UserSettings> | null> {
  let raw: string;
  try {
    raw = await fs.readFile(settingsFile(), 'utf8');
  } catch (err: unknown) {
    // Only a genuinely absent file means "first boot, use defaults". Every
    // other failure (permissions, I/O) must propagate: the defaults are
    // totpEnabled:false + an empty ipWhitelist, so failing open here would
    // silently switch off two-factor auth and the IP allowlist — and
    // saveUserSettings reads through this function, so the next write would
    // persist that loss permanently. Callers turn the rejection into a 503.
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
  // A parse failure is a genuine corruption — propagate it for the same reason. So is a list that
  // isn't one: read as empty it would let everybody in.
  const stored = JSON.parse(raw) as Partial<UserSettings> | null;
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) throw new Error('user-settings.json does not hold settings');
  const { ipWhitelist } = stored;
  if (ipWhitelist !== undefined && !(Array.isArray(ipWhitelist) && ipWhitelist.every((entry) => typeof entry === 'string'))) {
    throw new Error('ipWhitelist in user-settings.json is not a list of addresses');
  }
  return stored;
}

/**
 * Only what VirtPilot knows, and with sense in it: until 2.18.0 anything sent was written down. The
 * allowlist stays as it is, whatever is on it: an entry that matches nobody lets nobody in, and a
 * list emptied of its bad ones lets in everybody.
 */
function sensible(stored: Partial<UserSettings>): UserSettings {
  const whole = (v: unknown, low: number, high: number, otherwise: number): number => (Number.isInteger(v) ? Math.min(Math.max(v as number, low), high) : otherwise);
  const backup = (stored.backup ?? {}) as Partial<BackupSettings>;
  return {
    maxLogs: whole(stored.maxLogs, MIN_LOGS, MAX_LOGS, DEFAULT.maxLogs),
    ipWhitelist: stored.ipWhitelist ?? [],
    totpEnabled: Boolean(stored.totpEnabled),
    ...(stored.totpSecret ? { totpSecret: stored.totpSecret } : {}),
    ...(stored.totpPendingSecret ? { totpPendingSecret: stored.totpPendingSecret } : {}),
    backup: { retentionDays: whole(backup.retentionDays, 0, MAX_RETENTION_DAYS, DEFAULT.backup.retentionDays), compression: Boolean(backup.compression) },
    templateSetDismissed: Boolean(stored.templateSetDismissed),
  };
}

// getUserSettings runs on every authenticated request; log an undecryptable
// secret once rather than once per request.
const loggedSecretFailures = new Set<string>();
function warnUnreadableSecret(field: string, err: unknown): void {
  if (loggedSecretFailures.has(field)) return;
  loggedSecretFailures.add(field);
  console.error(
    `[settings] Could not decrypt ${field} from user-settings.json - ` +
    'ENCRYPTION_KEY has probably changed (a re-run of an older install.sh minted a fresh one). ' +
    'Two-factor authentication stays enabled and will reject every code until the secret is re-enrolled. ' +
    `Cause: ${err instanceof Error ? err.message : String(err)}`,
  );
}

export async function getUserSettings(): Promise<UserSettings> {
  const stored = await readStored();
  if (!stored) return { ...DEFAULT };
  const parsed = sensible(stored);
  // Decrypt at-rest secrets transparently. Legacy plaintext values pass
  // through unchanged so existing installs keep working. Each secret is
  // caught on its own: an unreadable secret is dropped (so nothing downstream
  // can verify against garbage) but totpEnabled is kept exactly as stored, so
  // a key rotation fails 2FA closed rather than switching it off. Letting the
  // throw escape instead would hang every request — Express 4 has nowhere to
  // route a rejection from an async handler.
  if (parsed.totpSecret) {
    try {
      parsed.totpSecret = decryptSecret(parsed.totpSecret);
    } catch (err) {
      warnUnreadableSecret('totpSecret', err);
      delete parsed.totpSecret;
      parsed.totpSecretUnreadable = true;
    }
  }
  if (parsed.totpPendingSecret) {
    try {
      parsed.totpPendingSecret = decryptSecret(parsed.totpPendingSecret);
    } catch (err) {
      // A pending secret is mid-enrolment only — dropping it just makes the
      // operator restart the 2FA setup wizard.
      warnUnreadableSecret('totpPendingSecret', err);
      delete parsed.totpPendingSecret;
    }
  }
  return parsed;
}

// Read, changed and written back one at a time, or of two changes at once the first is lost.
let saving: Promise<unknown> = Promise.resolve();

/** Of the backup settings, only those that change. */
export type SettingsUpdate = Omit<Partial<UserSettings>, 'backup'> & { backup?: Partial<BackupSettings> };

export function saveUserSettings(updates: SettingsUpdate): Promise<UserSettings> {
  const run = saving.then(() => save(updates));
  saving = run.catch(() => {});
  return run;
}

async function save(updates: SettingsUpdate): Promise<UserSettings> {
  const stored = await readStored();
  const current = await getUserSettings();
  const merged = sensible({ ...current, ...updates, backup: { ...current.backup, ...updates.backup } });

  // Encrypt secrets *just before* writing — keep `merged` in plaintext for
  // the return value so the caller's view is unchanged.
  const onDisk: Record<string, unknown> = {
    ...merged,
    totpSecret: encryptSecret(merged.totpSecret),
    totpPendingSecret: encryptSecret(merged.totpPendingSecret),
  };
  // An undecryptable secret must survive the write byte-for-byte. Re-encrypting
  // the dropped plaintext (undefined) would erase it, leaving totpEnabled:true
  // with no secret — a permanent lockout. Only an explicit update replaces it.
  if (current.totpSecretUnreadable && !('totpSecret' in updates)) onDisk.totpSecret = stored?.totpSecret;

  // Never in place: a half-written one no longer parses, which takes 2FA and the IP allowlist with it.
  await replaceFile(settingsFile(), JSON.stringify(onDisk, null, 2), 0o600);
  return merged;
}
