import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import fs from 'fs/promises';
import http from 'http';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';
import { downloadTo, DownloadCancelled } from './download.js';

let server: http.Server;
let base: string;
let dir: string;
let dest: string;
const seen: Array<string | undefined> = [];

beforeAll(async () => {
  process.env.ALLOW_PRIVATE_DOWNLOAD = '1';
  server = http.createServer((req, res) => {
    seen.push(req.headers['user-agent']);
    if (req.url === '/ok') res.end('image');
    else if (req.url === '/away') res.writeHead(302, { location: '/ok' }).end();
    else if (req.url === '/round') res.writeHead(302, { location: '/round' }).end();
    else if (req.url === '/short') {
      res.writeHead(200, { 'content-length': '100' });
      res.write('only this');
      setTimeout(() => res.destroy(), 20);
    } else if (req.url === '/slow') {
      res.writeHead(200, { 'content-length': '100' });
      res.write('and then nothing');
    } else res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  delete process.env.ALLOW_PRIVATE_DOWNLOAD;
  server.closeAllConnections();
  server.close();
});
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vp-dl-'));
  dest = path.join(dir, 'x');
});
afterEach(() => fs.rm(dir, { recursive: true, force: true }));

const fetchTo = (where: string, signal = new AbortController().signal) => {
  const progress = { bytesDownloaded: 0, totalBytes: 0 };
  return { progress, done: downloadTo(`${base}${where}`, dest, progress, signal) };
};

describe('downloadTo', () => {
  it('writes the file, says how far it is, and says who is asking', async () => {
    const { progress, done } = fetchTo('/ok');
    await done;
    expect(await fs.readFile(dest, 'utf8')).toBe('image');
    expect(progress.bytesDownloaded).toBe(5);
    expect(seen.at(-1)).toMatch(/^VirtPilot\/\d+\.\d+\.\d+/);
  });

  it('follows a redirect, and not for ever', async () => {
    await fetchTo('/away').done;
    expect(await fs.readFile(dest, 'utf8')).toBe('image');
    await expect(fetchTo('/round').done).rejects.toThrow(/redirects too many times/);
  });

  it('says what the server answered', async () => {
    await expect(fetchTo('/none').done).rejects.toThrow(/^127\.0\.0\.1:\d+ answered 404 Not Found\.$/);
  });

  it('never takes a download that was cut off for a whole one', async () => {
    await expect(fetchTo('/short').done).rejects.toThrow(/closed the connection before the end/);
  });

  it('stops when told to', async () => {
    const stop = new AbortController();
    const { done } = fetchTo('/slow', stop.signal);
    setTimeout(() => stop.abort(), 50);
    await expect(done).rejects.toBeInstanceOf(DownloadCancelled);
  });

  it('never writes over a file that is there', async () => {
    await fs.writeFile(dest, 'someone else\'s');
    await expect(fetchTo('/ok').done).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await fs.readFile(dest, 'utf8')).toBe('someone else\'s');
  });
});
