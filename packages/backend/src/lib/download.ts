// Fetches a URL into a file, for templates and ISOs alike.

import fs from 'fs';
import http from 'http';
import https from 'https';
import { pipeline } from 'stream/promises';
import path from 'path';
import { VERSION } from '../config.js';
import { assertRoom, whileThereIsRoom } from './diskRoom.js';
import { assertSafeDownloadUrl } from './safeUrl.js';

// Some mirrors, cloud.centos.org among them, answer 403 to a request that doesn't say who is
// asking, and the rest can see in their logs what a failing one was.
const HEADERS = { 'User-Agent': `VirtPilot/${VERSION} (+https://github.com/ptmplop/virtPilot)` };
const ANSWER_WITHIN_MS = 30_000;
/** Some mirrors are slow, and none is silent for this long and then goes on. */
const STALLED_AFTER_MS = 60_000;
const MAX_REDIRECTS = 5;

export class DownloadCancelled extends Error {
  constructor() {
    super('cancelled');
  }
}

export interface Progress {
  bytesDownloaded: number;
  /** 0 while the server hasn't said, and for one that never does. */
  totalBytes: number;
}

/** What a network failure is, without its code. */
function inWords(err: Error & { code?: string }, host: string): Error {
  switch (err.code) {
    case 'ECONNREFUSED': return new Error(`${host} refused the connection.`);
    case 'ETIMEDOUT':
    case 'EHOSTUNREACH':
    case 'ENETUNREACH': return new Error(`${host} can't be reached from this host.`);
    case 'ECONNRESET':
    case 'ERR_STREAM_PREMATURE_CLOSE': return new Error(`${host} closed the connection before the end.`);
    default: return err;
  }
}

async function get(from: string, signal: AbortSignal): Promise<{ res: http.IncomingMessage; host: string }> {
  let url = from;
  for (let redirects = 0; ; redirects++) {
    // Every hop: a public server can point at the host's own network. The connection goes to the
    // address this has looked at, as a second lookup could give another.
    const target = await assertSafeDownloadUrl(url);
    const host = target.url.host;
    if (signal.aborted) throw new DownloadCancelled();
    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const client = target.url.protocol === 'https:' ? https : http;
      const req = client.get(target.url, { headers: HEADERS, lookup: target.lookup, signal }, resolve);
      req.on('error', (err) => reject(inWords(err, host)));
      req.setTimeout(ANSWER_WITHIN_MS, () => req.destroy(new Error(`${host} did not answer within ${ANSWER_WITHIN_MS / 1000} seconds.`)));
    });
    const status = res.statusCode ?? 0;
    if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
      res.resume();
      if (redirects >= MAX_REDIRECTS) throw new Error(`${host} redirects too many times.`);
      url = new URL(res.headers.location, target.url).toString();
      continue;
    }
    if (status !== 200) {
      res.resume();
      throw new Error(`${host} answered ${status}${res.statusMessage ? ` ${res.statusMessage}` : ''}.`);
    }
    return { res, host };
  }
}

/** Downloads a URL to a new file. On any failure the file, or what there is of it, is the caller's to delete. */
export async function downloadTo(url: string, dest: string, progress: Progress, signal: AbortSignal): Promise<void> {
  try {
    const { res, host } = await get(url, signal);
    progress.totalBytes = Number(res.headers['content-length']) || 0;
    await assertRoom(path.dirname(dest), progress.totalBytes).catch((err: unknown) => {
      res.destroy();
      throw err;
    });
    const file = fs.createWriteStream(dest, { flags: 'wx', mode: 0o660 });
    let heard = Date.now();
    res.on('data', (chunk: Buffer) => {
      progress.bytesDownloaded += chunk.length;
      heard = Date.now();
    });
    // This one goes on for as long as the download, where the request's own stops at the first quiet spell.
    res.setTimeout(0);
    const watch = setInterval(() => {
      // Waiting on this host's own disk is not the server's silence.
      if (file.writableNeedDrain) heard = Date.now();
      else if (Date.now() - heard > STALLED_AFTER_MS) res.destroy(new Error(`${host} stopped sending: nothing came for ${STALLED_AFTER_MS / 1000} seconds.`));
    }, 5_000);
    try {
      await pipeline(res, whileThereIsRoom(path.dirname(dest)), file, { signal });
    } catch (err) {
      throw inWords(err as Error, host);
    } finally {
      clearInterval(watch);
    }
    if (progress.totalBytes > 0 && progress.bytesDownloaded !== progress.totalBytes) {
      throw new Error(`${host} sent ${progress.bytesDownloaded} bytes and had said it would be ${progress.totalBytes}.`);
    }
  } catch (err) {
    throw signal.aborted ? new DownloadCancelled() : err;
  }
}
