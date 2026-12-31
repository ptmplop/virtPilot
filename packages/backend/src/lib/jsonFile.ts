import fs from 'fs/promises';
import { randomUUID } from 'crypto';

// Files already reported, as some lists are read every few seconds.
const reported = new Set<string>();

/**
 * A list VirtPilot keeps in a file. No file is an empty list. A file that can't be read is an
 * error, never an empty list: the next change writes the list back, and would leave only itself.
 */
export async function readJsonList(file: string): Promise<unknown[]> {
  let raw: string;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      reported.delete(file);
      return parsed;
    }
  } catch { /* said below */ }
  // Not from here, as writes are atomic. Kept, as the next write would replace it.
  if (!reported.has(file)) {
    reported.add(file);
    console.warn(`[store] ${file} can't be read as a JSON list: copying it to .corrupt and starting empty`);
    await fs.copyFile(file, `${file}.corrupt`).catch(() => {});
  }
  return [];
}

/**
 * Replaces a file whole or not at all: a crash halfway or a full disk leaves the old one. On the disk
 * before it takes the old one's place, as a power cut can otherwise leave the name with nothing in it
 * (on XFS; ext4 sees to this itself).
 */
export async function replaceFile(file: string, text: string, mode?: number): Promise<void> {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await fs.open(tmp, 'w', mode);
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
}

export async function writeJsonList(file: string, list: readonly unknown[], mode?: number): Promise<void> {
  await replaceFile(file, JSON.stringify(list, null, 2), mode);
}
