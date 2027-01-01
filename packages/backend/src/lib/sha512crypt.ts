import { createHash, randomBytes } from 'crypto';

const ALPHABET = './0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const ROUNDS = 5000;

function sha512(parts: Buffer[]): Buffer {
  const hash = createHash('sha512');
  for (const part of parts) hash.update(part);
  return hash.digest();
}

/** As many bytes of the block, over and over, as are asked for. */
const fill = (block: Buffer, length: number) => Buffer.alloc(length, block);

/** The number's lowest bits first, six to a character. */
function encode(number: number, characters: number): string {
  let out = '';
  for (let i = 0; i < characters; i++, number >>= 6) out += ALPHABET[number & 63];
  return out;
}

const newSalt = () => [...randomBytes(16)].map((byte) => ALPHABET[byte & 63]).join('');

/**
 * A password as /etc/shadow keeps it (`$6$`), which every Linux guest can read: the hash glibc has
 * made since 2.7, as set down in https://www.akkadia.org/drepper/SHA-crypt.txt, whose steps these
 * are. `salt` is at most 16 characters of the alphabet above.
 */
export function sha512crypt(password: string, salt = newSalt()): string {
  const key = Buffer.from(password, 'utf8');
  const seed = Buffer.from(salt, 'latin1');

  const mixed = sha512([key, seed, key]);
  const start: Buffer[] = [key, seed, fill(mixed, key.length)];
  for (let bits = key.length; bits > 0; bits >>= 1) start.push(bits & 1 ? mixed : key);
  let digest = sha512(start);

  const keys = fill(sha512(Array<Buffer>(key.length).fill(key)), key.length);
  const seeds = fill(sha512(Array<Buffer>(16 + digest[0]!).fill(seed)), seed.length);
  for (let round = 0; round < ROUNDS; round++) {
    const odd = round % 2 === 1;
    const parts: Buffer[] = [odd ? keys : digest];
    if (round % 3) parts.push(seeds);
    if (round % 7) parts.push(keys);
    parts.push(odd ? digest : keys);
    digest = sha512(parts);
  }

  // Three bytes at a time, one from each third of the digest. Which third comes first goes round.
  let out = '';
  for (let i = 0; i < 21; i++) {
    const three = [digest[i]!, digest[i + 21]!, digest[i + 42]!];
    const high = three[i % 3]!;
    const middle = three[(i + 1) % 3]!;
    const low = three[(i + 2) % 3]!;
    out += encode((high << 16) | (middle << 8) | low, 4);
  }
  return `$6$${salt}$${out}${encode(digest[63]!, 2)}`;
}
