import { Router, type Request } from 'express';
import { logged } from '../middleware/logged.js';
import * as storageDirService from '../services/storageDirService.js';
import { sendFailure } from '../lib/httpError.js';

export const storageRouter = Router();

interface SetDefaultBody {
  templates?: boolean;
  isos?: boolean;
  vmDisks?: boolean;
}

/** One that is there, for the activity log. */
const existing = async (req: Request) => {
  const dir = await storageDirService.getDir(req.params.id);
  return { subject: dir?.name ?? req.params.id, output: dir?.path };
};
const usedFor = ({ dir }: Record<string, unknown>) => {
  const { name, purposes } = dir as storageDirService.StorageDir;
  return `"${name}", for ${purposes.map((p) => ({ templates: 'templates', isos: 'ISOs', vmDisks: 'VM disks' })[p]).join(', ')}`;
};

storageRouter.get('/dirs', async (_req, res) => {
  try {
    const dirs = await storageDirService.listDirs();
    const withUsage = await Promise.all(
      dirs.map(async (dir) => ({ ...dir, usage: await storageDirService.getDirUsage(dir) })),
    );
    res.json({ dirs: withUsage });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

storageRouter.post('/dirs', logged('storage.create', (req) => ({ subject: String(req.body?.name), output: String(req.body?.path) }), usedFor), async (req, res) => {
  try {
    const { name, path: pathArg, purposes, setDefault } = req.body as {
      name?: string;
      path?: string;
      purposes?: storageDirService.StorageDirPurpose[];
      setDefault?: SetDefaultBody;
    };
    if (typeof name !== 'string' || typeof pathArg !== 'string' || !Array.isArray(purposes)) {
      return res.status(400).json({ error: 'name, path, and purposes are required' });
    }
    const result = await storageDirService.createDir({
      name,
      path: pathArg,
      purposes,
      setDefault,
    });
    res.json(result);
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

storageRouter.patch('/dirs/:id', logged('storage.update', existing, usedFor), async (req, res) => {
  try {
    const { name, purposes, setDefault, withoutMount } = req.body as {
      name?: string;
      purposes?: storageDirService.StorageDirPurpose[];
      setDefault?: SetDefaultBody;
      withoutMount?: boolean;
    };
    const dir = await storageDirService.updateDir(req.params.id, { name, purposes, setDefault, withoutMount });
    res.json({ dir });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

storageRouter.delete('/dirs/:id', logged('storage.delete', existing), async (req, res) => {
  try {
    await storageDirService.deleteDir(req.params.id, { keepFiles: req.query.keepFiles === 'true' });
    res.json({ ok: true });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});
