// Templates and ISOs on their way in, from a browser or from a URL.
//
// Whatever arrives is written under a name nothing lists, checked, and only then
// put in its place, in one step. So nobody can pick half a file for a VM, a file
// a VM is reading is never written into, and whatever goes wrong leaves nothing
// behind.

import type { NextFunction, Request, RequestHandler, Response } from 'express';
import fs from 'fs';
import fsp from 'fs/promises';
import multer from 'multer';
import path from 'path';
import { randomUUID } from 'crypto';
import { config } from '../config.js';
import { HttpError, badRequest, failureOf, notFound, sendFailure } from '../lib/httpError.js';
import { assertRoom } from '../lib/diskRoom.js';
import { DownloadCancelled, downloadTo, type Progress } from '../lib/download.js';
import { arrivingName } from '../lib/moveFile.js';
import { appendLog } from './logService.js';
import { assertSafeDownloadUrl, plainUrl } from '../lib/safeUrl.js';

const GB = 1024 ** 3;

// ─── From a browser ──────────────────────────────────────────────────────────

/**
 * Takes the one file of a multipart upload to the scratch folder and hands it on as `req.file`.
 * On the system disk rather than where it is going, because which folder that is may be a field
 * that only comes after the file.
 */
export function receiveFile(maxGb: number): RequestHandler {
  const scratch = path.join(config.storageRoot, '.uploads');
  const receive = multer({ dest: scratch, limits: { fileSize: maxGb * GB, files: 1 } }).single('file');
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      await assertRoom(scratch, Math.min(Number(req.headers['content-length']) || 0, maxGb * GB));
    } catch (err) {
      return sendFailure(res, err);
    }
    return receive(req, res, (err: unknown) => {
      if (!err) return next();
      if (req.destroyed || res.headersSent) return undefined;
      if (err instanceof multer.MulterError) {
        return sendFailure(res, err.code === 'LIMIT_FILE_SIZE'
          ? new HttpError(413, `The file is larger than ${maxGb} GB, the most that can be uploaded.`)
          : badRequest('The upload must be one file, in a field called "file".'));
      }
      return sendFailure(res, err);
    });
  };
}

/** Handles an uploaded file and deletes it, unless it was moved to where it belongs. */
export async function withUpload(req: Request, handle: (file: { path: string; name: string }) => Promise<void>): Promise<void> {
  if (!req.file) throw badRequest('No file was uploaded.');
  const uploaded = req.file.path;
  try {
    // The name is whatever the browser sent, "../../etc/cron.d/x" included.
    await handle({ path: uploaded, name: path.basename(req.file.originalname) });
  } finally {
    await fsp.unlink(uploaded).catch(() => { /* moved */ });
  }
}

/** A multipart field is text, a JSON one can be a boolean. */
export const isTrue = (v: unknown): boolean => v === true || v === 'true' || v === '1';

/** Which storage directory the template or ISO in a request's address is in, if it says: ?storageDirId=. */
export const folderOf = (req: Request): string | undefined => (typeof req.query.storageDirId === 'string' && req.query.storageDirId ? req.query.storageDirId : undefined);

// ─── From a URL ──────────────────────────────────────────────────────────────

export interface DownloadJob extends Progress {
  filename: string;
  status: 'downloading' | 'processing' | 'done' | 'error' | 'cancelled';
  error?: string;
}

/** How long a finished job can still be asked about. The browser asks every second or so. */
const KEEP_MS = 10 * 60_000;

export class Downloads {
  private readonly jobs = new Map<string, DownloadJob & { stop: AbortController }>();

  constructor(private readonly what: 'template' | 'iso') {}

  /**
   * Starts one and returns its ID at once. `finish` gets the whole file, under its passing name in
   * the folder it is going to, and returns what it ended up being called.
   */
  start(url: string, folder: string, filename: string, finish: (arrived: string) => Promise<string>): string {
    const jobId = randomUUID();
    const job = { filename, status: 'downloading' as DownloadJob['status'], bytesDownloaded: 0, totalBytes: 0, stop: new AbortController() } as DownloadJob & { stop: AbortController };
    this.jobs.set(jobId, job);
    void this.run(jobId, job, url, path.join(folder, arrivingName()), finish);
    return jobId;
  }

  private async run(jobId: string, job: DownloadJob & { stop: AbortController }, url: string, arriving: string, finish: (arrived: string) => Promise<string>): Promise<void> {
    // In the journal too, with when it began and what was cancelled.
    const say = (text: string) => console.log(`[${this.what}-download] ${text} jobId=${jobId} file=${job.filename}`);
    const startedAt = Date.now();
    const log = (status: 'success' | 'error', output: string) => void appendLog({ type: `${this.what}.download`, subject: job.filename, status, output, durationMs: Date.now() - startedAt });
    say(`start url=${plainUrl(url)}`);
    try {
      await downloadTo(url, arriving, job, job.stop.signal);
      job.status = 'processing';
      job.filename = await finish(arriving);
      job.status = 'done';
      log('success', `From ${plainUrl(url)}`);
      say(`done bytes=${job.bytesDownloaded} seconds=${Math.round((Date.now() - startedAt) / 1000)}`);
    } catch (err) {
      job.status = err instanceof DownloadCancelled ? 'cancelled' : 'error';
      if (job.status === 'error') {
        job.error = failureOf(err).error;
        log('error', job.error);
      }
      say(`${job.status}${job.error ? ` ${job.error}` : ''}`);
    } finally {
      await fsp.unlink(arriving).catch(() => { /* moved */ });
      setTimeout(() => this.jobs.delete(jobId), KEEP_MS).unref();
    }
  }

  get(jobId: string): DownloadJob {
    const job = this.jobs.get(jobId);
    if (!job) throw notFound('There is no such download, or it finished a while ago.');
    const { filename, bytesDownloaded, totalBytes, status, error } = job;
    return { filename, bytesDownloaded, totalBytes, status, error };
  }

  /** Those on their way, for a page that is opened meanwhile. */
  running(): Array<DownloadJob & { jobId: string }> {
    return [...this.jobs]
      .filter(([, { status }]) => status === 'downloading' || status === 'processing')
      .map(([jobId]) => ({ jobId, ...this.get(jobId) }));
  }

  cancel(jobId: string): void {
    this.get(jobId);
    this.jobs.get(jobId)!.stop.abort();
  }
}

/** The name a URL gives its file. Refuses one that can't be fetched before anything is made ready for it. */
export async function checkUrl(raw: unknown): Promise<{ url: string; name: string }> {
  if (typeof raw !== 'string' || !raw.trim()) throw badRequest('A URL is required.');
  try {
    const { url } = await assertSafeDownloadUrl(raw.trim());
    let name = path.basename(url.pathname);
    try { name = decodeURIComponent(name); } catch { /* as it is */ }
    return { url: raw.trim(), name: path.basename(name) };
  } catch (err) {
    throw badRequest(err instanceof Error ? err.message : 'That is not a URL that can be downloaded from.');
  }
}

/** Reads the start of a file. */
export async function firstBytes(file: string, count: number): Promise<Buffer> {
  const handle = await fsp.open(file, 'r');
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(count), 0, count, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** A stream into a new file, refused if there is one. */
export const intoNewFile = (file: string): fs.WriteStream => fs.createWriteStream(file, { flags: 'wx', mode: 0o660 });
