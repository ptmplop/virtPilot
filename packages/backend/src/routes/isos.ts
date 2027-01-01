import { Router, type Request } from 'express';
import path from 'path';
import fs from 'fs';
import zlib from 'zlib';
import { Transform } from 'stream';
import { pipeline } from 'stream/promises';
import fsp from 'fs/promises';
import { logged } from '../middleware/logged.js';
import * as storageService from '../services/storageService.js';
import * as storageDirService from '../services/storageDirService.js';
import type { StorageDir } from '../services/storageDirService.js';
import { checkUrl, Downloads, firstBytes, folderOf, intoNewFile, isTrue, receiveFile, withUpload } from '../services/arrivalService.js';
import { assertIsoFree } from '../services/diskUseService.js';
import { runInto } from '../services/safeExec.js';
import { isoFilename } from '../lib/arrivalNames.js';
import { validateFilename } from '../lib/validate.js';
import { whileThereIsRoom } from '../lib/diskRoom.js';
import { badRequest, HttpError, sendFailure } from '../lib/httpError.js';
import { arrivingName } from '../lib/moveFile.js';

export const isosRouter = Router();

const named = (req: Request) => ({ subject: req.params.filename });

const downloads = new Downloads('iso');

// Cap on the *decompressed* size of an upload. The upload's own limit is on the
// bytes on the wire, so without this a few-MB gzip bomb can fill the volume that
// also holds vms/ and virtpilot.db. Comfortably above any real installer image.
const MAX_UNPACKED_GB = 100;

function upTo(maxGb: number): Transform {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      seen += chunk.length;
      if (seen > maxGb * 1024 ** 3) cb(new HttpError(413, `The file unpacks to more than ${maxGb} GB, the most that is allowed.`));
      else cb(null, chunk);
    },
  });
}

/** Unpacks what arrived into a new file if it is an archive, by what is in it and not only what it is called. False if it isn't one. */
async function unpack(arrived: string, originalName: string, into: string): Promise<boolean> {
  const room = whileThereIsRoom(path.dirname(into));
  const magic = await firstBytes(arrived, 2);
  if (!(magic[0] === 0x1f && magic[1] === 0x8b)) return false;
  if (!/\.(?:tar\.gz|tgz)$/i.test(originalName)) {
    await pipeline(fs.createReadStream(arrived), zlib.createGunzip(), upTo(MAX_UNPACKED_GB), room, intoNewFile(into)).catch((err: NodeJS.ErrnoException) => {
      throw err.code?.startsWith('Z_') ? new HttpError(422, 'The file is a damaged archive: it could not be unpacked.') : err;
    });
    return true;
  }
  // Only the contents of the first ISO in it, to a file whose name nothing in the archive has a say in.
  await runInto('tar', ['-xzOf', arrived, '--wildcards', '--no-anchored', '--ignore-case', '--occurrence=1', '*.iso'], upTo(MAX_UNPACKED_GB), room, intoNewFile(into)).catch((err: { stderr?: string }) => {
    if (/Not found in archive/.test(err.stderr ?? '')) throw new HttpError(422, 'There is no .iso file in the archive.');
    throw err.stderr !== undefined ? new HttpError(422, 'The file is a damaged archive: it could not be unpacked.') : err;
  });
  if ((await fsp.stat(into)).size === 0) throw new HttpError(422, 'There is no .iso file in the archive.');
  return true;
}

/** Puts an ISO that has fully arrived in its place, out of its archive if it came in one, with its display name if it has one. */
async function accept(arrived: string, originalName: string, dir: StorageDir, displayName: unknown, overwrite: boolean): Promise<string> {
  const filename = isoFilename(originalName);
  const dest = await storageService.destinationFor('isos', dir, filename, overwrite);
  if (overwrite) await assertIsoFree(dest, 'replaced');
  const unpacked = path.join(path.dirname(dest), arrivingName());
  try {
    await storageService.settle(await unpack(arrived, originalName, unpacked) ? unpacked : arrived, dest, { overwrite, stillFree: () => assertIsoFree(dest, 'replaced'), displayName });
  } finally {
    await fsp.unlink(unpacked).catch(() => { /* moved, or never needed */ });
  }
  return filename;
}

isosRouter.get('/', async (_req, res) => {
  try {
    res.json(await storageService.listIsos());
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

isosRouter.post('/upload', receiveFile(50), logged('iso.upload', (req) => ({ subject: isoFilename(path.basename(req.file!.originalname)) })), async (req, res) => {
  try {
    await withUpload(req, async (file) => {
      const { storageDirId, name, overwrite } = req.body as Record<string, unknown>;
      const dir = await storageDirService.pickDir('isos', storageDirId);
      const filename = await accept(file.path, file.name, dir, name, isTrue(overwrite));
      res.json({ filename, storageDirId: dir.id });
    });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

isosRouter.post('/download', async (req, res) => {
  try {
    const { url: rawUrl, filename: wanted, name, storageDirId, overwrite } = req.body as Record<string, unknown>;
    const { url, name: fromUrl } = await checkUrl(rawUrl);
    // With its archive extension, which says how to unpack it.
    const originalName = (typeof wanted === 'string' && wanted.trim()) || fromUrl || `download-${Date.now()}.iso`;
    const filename = isoFilename(originalName);
    const dir = await storageDirService.pickDir('isos', storageDirId);
    // Refused now rather than after the hour it takes to arrive, and looked at again then.
    const dest = await storageService.destinationFor('isos', dir, filename, isTrue(overwrite));
    if (isTrue(overwrite)) await assertIsoFree(dest, 'replaced');
    const jobId = downloads.start(url, path.dirname(dest), filename, (arrived) => accept(arrived, originalName, dir, name, isTrue(overwrite)));
    res.json({ jobId, filename, storageDirId: dir.id });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

isosRouter.get('/download', (_req, res) => {
  res.json({ downloads: downloads.running() });
});

isosRouter.get('/download/:jobId', (req, res) => {
  try {
    res.json(downloads.get(req.params.jobId));
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

isosRouter.delete('/download/:jobId', (req, res) => {
  try {
    downloads.cancel(req.params.jobId);
    res.json({ ok: true });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

// Move an ISO to a different storage dir. A VM with it in a drive has its whole
// path in its definition, so one that is in use stays where it is.
isosRouter.post('/:filename/move', logged('iso.move', named, ({ from, to }) => `From "${(from as StorageDir).name}" to "${(to as StorageDir).name}"`), async (req, res) => {
  try {
    const filename = validateFilename(req.params.filename);
    const { storageDirId } = req.body as { storageDirId?: unknown };
    if (typeof storageDirId !== 'string' || !storageDirId) throw badRequest('storageDirId is required');
    const from = folderOf(req);
    const file = await storageService.resolveIsoPath(filename, from);
    const { fromDir, toDir } = await storageService.moveIso(filename, from, storageDirId, () => assertIsoFree(file, 'moved'));
    res.json({ ok: true, filename, from: { id: fromDir.id, name: fromDir.name }, to: { id: toDir.id, name: toDir.name } });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

isosRouter.patch('/:filename', logged('iso.rename', (req) => ({ ...named(req), output: `Shown as "${String((req.body as { name?: unknown }).name).trim()}"` })), async (req, res) => {
  try {
    const filename = validateFilename(req.params.filename);
    const { name } = req.body as { name?: unknown };
    if (typeof name !== 'string' || !name.trim()) throw badRequest('name is required');
    await storageService.setIsoDisplayName(filename, folderOf(req), name.trim());
    res.json({ ok: true });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

isosRouter.delete('/:filename', logged('iso.delete', named), async (req, res) => {
  try {
    const filename = validateFilename(req.params.filename);
    const from = folderOf(req);
    await assertIsoFree(await storageService.resolveIsoPath(filename, from), 'deleted');
    await storageService.deleteIso(filename, from);
    res.json({ ok: true });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});
