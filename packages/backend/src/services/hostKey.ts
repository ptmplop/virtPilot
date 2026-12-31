// The key this host signs in to its guests with: a VM made from a template lets it in, and the SSH console
// uses it. Made the first time it is needed, in the service user's own ~/.ssh.

import fs from 'fs/promises';
import path from 'path';
import { replaceFile } from '../lib/jsonFile.js';
import { run } from './safeExec.js';

export interface HostKey { privateKey: Buffer; publicKey: string }

// One of no length is what a power cut leaves of a file that was only just made.
const written = (file: string): Promise<boolean> => fs.stat(file).then((stat) => stat.size > 0, () => false);

async function readOrMake(): Promise<HostKey> {
  const dir = path.join(process.env.HOME ?? '/root', '.ssh');
  const file = path.join(dir, 'id_ed25519');
  if (!(await written(file))) {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.rm(file, { force: true });
    await run('ssh-keygen', ['-q', '-t', 'ed25519', '-f', file, '-N', '', '-C', 'virtpilot-host']);
  }
  // The guests know the half that is there, so the other is worked out from it.
  if (!(await written(`${file}.pub`))) await replaceFile(`${file}.pub`, `${await run('ssh-keygen', ['-y', '-f', file])}\n`);
  return { privateKey: await fs.readFile(file), publicKey: (await fs.readFile(`${file}.pub`, 'utf8')).trim() };
}

let underWay: Promise<HostKey | null> | undefined;

/**
 * Null if there is none and none can be made: guests still have their passwords. Whoever asks while it is being
 * made waits for that one. Before 2.18.3 two VMs made at the same moment on a new host each started ssh-keygen,
 * and the second one asked whether to overwrite the first one's key and waited for an answer for ever (measured).
 */
export function hostKey(): Promise<HostKey | null> {
  underWay ??= readOrMake()
    .catch((err: unknown) => {
      console.error('[ssh] No key for this host to sign in to its guests with:', err);
      return null;
    })
    .finally(() => { underWay = undefined; });
  return underWay;
}
