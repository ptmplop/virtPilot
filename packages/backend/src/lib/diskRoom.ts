// Whether something fits on a disk, asked before it is written there.
//
// What doesn't fit takes the last of a disk before it fails, and that is not
// only its own problem: QEMU pauses every VM on that disk that has to write
// something new just then, and it stays paused once there is room again.

import fs from 'fs/promises';
import { Transform } from 'stream';
import { HttpError } from './httpError.js';

const MB = 1024 ** 2;
const GB = 1024 ** 3;

export interface Room { freeBytes: number; totalBytes: number }

/** What a copy always leaves: figures are never exact, and it mustn't be what takes the last of a disk. */
export const keptFree = ({ totalBytes }: Room): number => Math.min(totalBytes / 100, 256 * MB);

/** Rounded the way that can't make a refusal look wrong: what is needed up, what there is down. */
function inWords(bytes: number, round: (n: number) => number): string {
  return bytes >= GB ? `${(round(bytes / GB * 10) / 10)} GB` : `${round(bytes / MB)} MB`;
}

/** Some shares and FUSE file systems say 0 for everything, which is no answer. */
const says = ({ totalBytes }: Room): boolean => totalBytes > 0;

/** Why something of this size can't go there, or null if it can or that can't be told. */
export function whyNoRoom(folder: string, needs: number, room: Room): string | null {
  if (!says(room)) return null;
  const spare = keptFree(room);
  if (needs <= room.freeBytes - spare) return null;
  const said = `There isn't room for this: it needs up to ${inWords(needs, Math.ceil)}, and the disk that holds ${folder} has ${inWords(room.freeBytes, Math.floor)} free`;
  return needs > room.freeBytes ? `${said}.` : `${said}, the last ${inWords(spare, Math.ceil)} of which is always left.`;
}

async function roomOn(folder: string): Promise<Room> {
  const { bsize, blocks, bavail } = await fs.statfs(folder);
  return { freeBytes: bavail * bsize, totalBytes: blocks * bsize };
}

/** Refuses what doesn't fit. For a folder that is known to be there and to answer. */
export async function assertRoom(folder: string, needs: number): Promise<void> {
  const why = whyNoRoom(folder, needs, await roomOn(folder));
  if (why) throw new HttpError(507, why);
}

/** Between two looks at the disk. */
const STEP = 64 * MB;

/** Lets data through to a file for as long as there is room, for what can't say how much of it is coming. */
export function whileThereIsRoom(folder: string): Transform {
  let sinceLook = STEP;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      sinceLook += chunk.length;
      if (sinceLook < STEP) return done(null, chunk);
      sinceLook = 0;
      roomOn(folder).then((room) => {
        if (!says(room) || room.freeBytes - keptFree(room) >= STEP) done(null, chunk);
        else done(new HttpError(507, `It was stopped before it could fill the disk that holds ${folder}.`));
      }, done);
    },
  });
}
