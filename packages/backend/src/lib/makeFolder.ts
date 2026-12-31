// `mkdir -p`, but one that says what is wrong. Node 20's own calls a full disk
// and a read-only one "no such file or directory" (measured; a plain mkdir
// gives the reason).

import fs from 'fs/promises';
import path from 'path';

const isThere = (folder: string): Promise<boolean> => fs.access(folder).then(() => true, () => false);

/** Makes a folder and those above it. Returns the topmost one that wasn't there, or undefined if all were. */
export async function makeFolder(folder: string): Promise<string | undefined> {
  try {
    return await fs.mkdir(folder, { recursive: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    let first = path.resolve(folder);
    while (!await isThere(path.dirname(first)) && path.dirname(first) !== first) first = path.dirname(first);
    await fs.mkdir(first);
    // It could be made after all, so whatever was in the way has gone.
    await fs.mkdir(folder, { recursive: true });
    return first;
  }
}
