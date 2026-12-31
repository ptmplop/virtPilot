import path from 'path';
import { randomUUID } from 'crypto';
import { config } from '../config.js';
import { conflict } from '../lib/httpError.js';
import { readJsonList, writeJsonList } from '../lib/jsonFile.js';

export interface SshKey {
  id: string;
  name: string;
  publicKey: string;
  createdAt: string;
}

const keysFile = () => path.join(config.storageRoot, 'ssh-keys.json');

/** Throws if the file can't be read: taken for no keys, the next one added would be the only one left. */
export const listSshKeys = async (): Promise<SshKey[]> => (await readJsonList(keysFile())) as SshKey[];

// Read, changed and written back one at a time, or of two changes at once the first is lost.
let changes: Promise<unknown> = Promise.resolve();
function changeKeys(change: (keys: SshKey[]) => SshKey[]): Promise<void> {
  const run = changes.then(async () => writeJsonList(keysFile(), change(await listSshKeys())));
  changes = run.catch(() => {});
  return run;
}

// Two lines are the same key when their type and base64 body match; the trailing
// comment is free text and does not make a different key.
export function sameSshKey(a: string, b: string): boolean {
  const [ta, ba] = a.trim().split(/\s+/);
  const [tb, bb] = b.trim().split(/\s+/);
  return !!ta && !!ba && ta === tb && ba === bb;
}

export async function addSshKey(name: string, publicKey: string): Promise<SshKey> {
  const key: SshKey = { id: randomUUID(), name, publicKey: publicKey.trim(), createdAt: new Date().toISOString() };
  await changeKeys((keys) => {
    // Saving the same key twice only produced a second, indistinguishable entry —
    // and a VM provisioned with both would carry the key twice in authorized_keys.
    const existing = keys.find((k) => sameSshKey(k.publicKey, publicKey));
    if (existing) throw conflict(`This key is already saved as "${existing.name}"`);
    return [...keys, key];
  });
  return key;
}

export async function deleteSshKey(id: string): Promise<boolean> {
  let found = false;
  await changeKeys((keys) => {
    found = keys.some((k) => k.id === id);
    return keys.filter((k) => k.id !== id);
  });
  return found;
}
