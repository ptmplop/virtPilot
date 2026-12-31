// Sends a disk to a browser that is saving it to a file. The address holds a
// ticket good for one download (see download-ticket in vms.ts) in place of the
// login, which has no business in an address.

import { Router } from 'express';
import fs from 'fs';
import { pipeline } from 'stream/promises';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { failureOf, HttpError, sendFailure } from '../lib/httpError.js';
import { isIpAllowed } from '../lib/ipAllowlist.js';
import { appendLog } from '../services/logService.js';
import { getUserSettings } from '../services/userSettingsService.js';
import { claimDiskDownload } from '../services/vmDiskFiles.js';

export const downloadsRouter = Router();

function readTicket(raw: unknown): { id: string; vmUuid: string } {
  if (typeof raw !== 'string' || !raw) throw new HttpError(400, 'The download ticket is missing.');
  let ticket: { scope?: unknown; id?: unknown; vmUuid?: unknown };
  try {
    ticket = jwt.verify(raw, config.jwtSecret) as typeof ticket;
  } catch {
    throw new HttpError(401, 'This download link has expired. Start the download again.');
  }
  // Every login is signed with the same secret.
  if (ticket.scope !== 'disk-download' || typeof ticket.id !== 'string' || typeof ticket.vmUuid !== 'string') throw new HttpError(403, 'This is not a download ticket.');
  return { id: ticket.id, vmUuid: ticket.vmUuid };
}

downloadsRouter.get('/disk', async (req, res) => {
  try {
    const { id, vmUuid } = readTicket(req.query.t);
    if (!isIpAllowed(req.ip, (await getUserSettings()).ipWhitelist)) throw new HttpError(403, 'IP not allowed');
    const download = claimDiskDownload(id);
    if (!download) throw new HttpError(401, 'This download link has been used already, or has expired. Start the download again.');

    const start = Date.now();
    const log = (status: 'success' | 'error', output: string) =>
      void appendLog({ type: 'vm.disk.download', subject: download.vmName, subjectUuid: vmUuid, status, output, durationMs: Date.now() - start });
    try {
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Length', String(download.sizeBytes));
      res.setHeader('Content-Disposition', `attachment; filename="${download.name}"`);
      res.setHeader('Cache-Control', 'no-store');
      await pipeline(fs.createReadStream(download.file), res);
      log('success', `Downloaded ${download.name} (${download.sizeBytes} bytes)`);
    } catch (err) {
      // The headers have gone, so there is nothing left to say it with but breaking off.
      log('error', `The download of ${download.name} broke off: ${(err as NodeJS.ErrnoException).code === 'ERR_STREAM_PREMATURE_CLOSE' ? 'the browser went away.' : failureOf(err).error}`);
      res.destroy();
    } finally {
      await download.done();
    }
  } catch (err: unknown) {
    if (!res.headersSent) sendFailure(res, err);
  }
});
