import fs from 'fs/promises';
import path from 'path';
import { config } from '../config.js';
import { writeJsonList } from '../lib/jsonFile.js';
import { encryptSecret, decryptSecret, isEncrypted } from '../lib/secretsCrypto.js';

export interface VmNetworkAlloc {
  networkId: string;
  mac: string;
  /** Assigned IP — only present for bridge/static networks */
  ip?: string;
  isPrimary: boolean;
}

export interface VmMeta {
  /** Storage identity — never changes */
  uuid: string;
  /** User-typed display label — mutable via rename */
  name: string;
  username: string;
  password: string;
  /** What is stored, where ENCRYPTION_KEY isn't the one it was written with. `password` is empty then. Never in a file under this name. */
  sealedPassword?: string;
  networks?: VmNetworkAlloc[];
  createdAt: string;
  sourceTemplateFilename?: string;
}

const metaPath = () => path.join(config.storageRoot, 'vm-metadata.json');

// Every mutator is a read-modify-write over one file, and several routes can
// be in flight at once, so they queue behind a single promise chain. Rejections
// are swallowed on the chain itself (but still surface to the caller) so one
// failed mutation doesn't poison every later one.
let mutationQueue: Promise<unknown> = Promise.resolve();

function serialised<T>(fn: () => Promise<T>): Promise<T> {
  const next = mutationQueue.then(fn, fn);
  mutationQueue = next.catch(() => {});
  return next;
}

// Move an unparsable metadata file aside so the next write can start fresh.
// Throws the original parse error if it can't be moved — pretending the file is
// empty while it is still in place would let the next write destroy data we
// might otherwise have recovered by hand.
async function quarantineCorruptFile(parseErr: unknown): Promise<void> {
  const quarantined = `${metaPath()}.corrupt-${Date.now()}`;
  try {
    await fs.rename(metaPath(), quarantined);
  } catch (renameErr) {
    // Already moved by a concurrent read — the file is healed either way.
    if ((renameErr as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw parseErr;
  }
  console.error(
    `[vm-meta] vm-metadata.json was unreadable (${(parseErr as Error).message}) - moved to ${quarantined}; continuing with an empty list`
  );
}

async function readAllRaw(): Promise<VmMeta[]> {
  let raw: string;
  try {
    raw = await fs.readFile(metaPath(), 'utf8');
  } catch (err) {
    // A missing file legitimately means "no VMs recorded yet". Anything else
    // (EACCES, EIO) must propagate — returning [] here would make the next
    // write replace real metadata with an empty list.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  if (raw.trim() === '') return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error('vm-metadata.json is corrupt (expected an array)');
    return parsed as VmMeta[];
  } catch (err) {
    // Unreadable *content* is the one failure we can safely self-heal. Refusing
    // it outright bricked the whole install — VM detail, firewall, backups, SSH
    // and downloads all 500 — with nothing in the product able to rewrite the
    // file, so repair needed shell access. The bytes are already useless, so
    // set them aside and carry on from []. Read/permission errors above still
    // propagate: those mean the real data is intact and must not be overwritten.
    await quarantineCorruptFile(err);
    return [];
  }
}

/** A record as it goes into a file: with its password encrypted, or still as it was if this key can't read it. */
export function sealed({ sealedPassword, ...meta }: VmMeta): VmMeta {
  return { ...meta, password: meta.password ? encryptSecret(meta.password)! : sealedPassword ?? '' };
}

/** The reverse. Another ENCRYPTION_KEY must not take down every page of a VM, nor its backups: the record is still useful without its password. */
export function opened(meta: VmMeta): VmMeta {
  try {
    return { ...meta, password: decryptSecret(meta.password) ?? '' };
  } catch {
    return { ...meta, password: '', sealedPassword: meta.password };
  }
}

let saidUnreadable = false;

async function readAll(): Promise<VmMeta[]> {
  const all = (await readAllRaw()).map(opened);
  const unreadable = all.filter((m) => m.sealedPassword).length;
  // Once: the list of VMs reads this every few seconds.
  if (unreadable > 0 && !saidUnreadable) {
    console.warn(`[vm-meta] The passwords of ${unreadable} VM(s) can't be read, as they were stored with another ENCRYPTION_KEY than the one in packages/backend/.env`);
    saidUnreadable = true;
  }
  return all;
}

/**
 * Changes the records as they are in the file, with the passwords encrypted. Decrypted and encrypted again, as
 * before 2.18.4, every VM's was lost at the next change while ENCRYPTION_KEY wasn't the one they were written with.
 */
function change(edit: (stored: VmMeta[]) => VmMeta[]): Promise<void> {
  return serialised(async () => {
    const next = edit(await readAllRaw()).map((m) => (isEncrypted(m.password) ? m : sealed(m)));
    await writeJsonList(metaPath(), next, 0o600);
  });
}

export function saveVmMeta(meta: VmMeta): Promise<void> {
  return change((all) => [...all.filter((m) => m.uuid !== meta.uuid), sealed(meta)]);
}

export async function getVmMeta(uuid: string): Promise<VmMeta | null> {
  const all = await readAll();
  return all.find((m) => m.uuid === uuid) ?? null;
}

export async function listVmMetas(): Promise<VmMeta[]> {
  return readAll();
}

export function deleteVmMeta(uuid: string): Promise<void> {
  return change((all) => all.filter((m) => m.uuid !== uuid));
}

/**
 * Updates the friendly name on an existing meta record. Used by the rename
 * flow — UUID is the stable key, only the label changes.
 */
export function setVmMetaName(uuid: string, newName: string): Promise<void> {
  return change((all) => all.map((m) => (m.uuid === uuid ? { ...m, name: newName } : m)));
}

/** For a NIC that came or went. */
export function changeVmMetaNetworks(uuid: string, edit: (networks: VmNetworkAlloc[]) => VmNetworkAlloc[]): Promise<void> {
  return change((all) => all.map((m) => (m.uuid === uuid ? { ...m, networks: edit(m.networks ?? []) } : m)));
}
