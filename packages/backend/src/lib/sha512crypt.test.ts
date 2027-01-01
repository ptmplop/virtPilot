import { describe, it, expect } from 'vitest';
import { sha512crypt } from './sha512crypt.js';

describe('a password as /etc/shadow keeps it', () => {
  // Made with `openssl passwd -6 -salt <salt> -stdin`.
  it.each([
    ['Hello world!', 'saltstring', 'svn8UoSVapNtMuq1ukKS4tPQd8iKwSMHWjl/O817G3uBnIFNjnQJuesI68u4OTLiBFdcbYEdFCoEOfaS35inz1'],
    ['This is just a test', 'toolongsaltstrin', 'lQ8jolhgVRVhY4b5pZKaysCLi0QBxGoNeKQzQ3glMhwllF7oGDZxUhx1yxdYcz/e1JSbq3y6JMxxl8audkUEm0'],
    ['a', 'aB3./xYz09QwErTy', 'OnCxmIccKXIivoLUcw25SNQV7CgVNUNWriXAbaR4eEY105eVeq8YyXCtgCR3BLkYyOZhsv.wgtdKVsmy7flOM.'],
    ['päss€ 😀 "q" \\ #:', 'aB3./xYz09QwErTy', 'cYq.d5EnubEPi/cHf46UkC2Cwvt0Y6MRWHIICMQdwdVLF9L0UNqVoPD4VId991KvT9o74KPqivBmvXtyFIRSG.'],
    // The digest's own length, one less and one more.
    ['x'.repeat(63), 'aB3./xYz09QwErTy', 'xymKqZ05PZbk4TAK.J9Y/ORMWDWN/IFNBiSuj21ezWA6SUbqiNF7YEmj16TxD38rkxEVwP3Si7qLmVpNpoBSJ0'],
    ['y'.repeat(64), 'aB3./xYz09QwErTy', '7/HKK2fNL/GevM2SCqsCf7w.Zyo3R3PWpmfYGroljGvPsp3xCF1A3LEN4oMDABzauQPzHytGjQuIuZGFhVB59/'],
    ['z'.repeat(65), 'aB3./xYz09QwErTy', 'U5d2ZqHyLA52R8yQW8a5INGfzKBE2CDS9sS19PnY0agoLiwaU2a72w3wS.ibexBI8VUNNcEGMNVw5HI.fm.Iv/'],
    ['w'.repeat(200), 'aB3./xYz09QwErTy', '8aBiYsgDJ.UGll20vOC65Ie6HSC2LNpNShuWlvXQXbAtXb48PjbqBDYsC5zFFVvg2twPyMg9UVHfWGT1snKnv1'],
  ])('is what openssl makes of it: %s', (password, salt, hash) => {
    expect(sha512crypt(password, salt)).toBe(`$6$${salt}$${hash}`);
  });

  it('has another salt every time', () => {
    const [one, two] = [sha512crypt('same'), sha512crypt('same')];
    expect(one).toMatch(/^\$6\$[./0-9A-Za-z]{16}\$[./0-9A-Za-z]{86}$/);
    expect(two).not.toBe(one);
    expect(sha512crypt('same', one.split('$')[2])).toBe(one);
  });
});
