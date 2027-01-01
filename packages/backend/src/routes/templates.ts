import { Router, type Request } from 'express';
import path from 'path';
import { logged } from '../middleware/logged.js';
import * as storageService from '../services/storageService.js';
import * as storageDirService from '../services/storageDirService.js';
import type { StorageDir } from '../services/storageDirService.js';
import { checkUrl, Downloads, folderOf, isTrue, receiveFile, withUpload } from '../services/arrivalService.js';
import { assertTemplateFree } from '../services/diskUseService.js';
import { saveUserSettings } from '../services/userSettingsService.js';
import { templateFilename } from '../lib/arrivalNames.js';
import { validateFilename } from '../lib/validate.js';
import { badRequest, failureOf, sendFailure } from '../lib/httpError.js';

export const templatesRouter = Router();

const named = (req: Request) => ({ subject: req.params.filename });

const downloads = new Downloads('template');

/** Checks an image that has fully arrived and puts it in its place, with its display name if it has one. */
async function accept(arrived: string, dir: StorageDir, filename: string, displayName: unknown, overwrite: boolean): Promise<void> {
  await storageService.assertTemplateImage(arrived);
  const dest = await storageService.destinationFor('templates', dir, filename, overwrite);
  // The new file would be under every disk built on the old one, and none of them would make sense any more.
  await storageService.settle(arrived, dest, { overwrite, stillFree: () => assertTemplateFree(dest, 'replaced'), displayName });
}

templatesRouter.get('/', async (_req, res) => {
  try {
    res.json(await storageService.listTemplates());
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

templatesRouter.post('/upload', receiveFile(100), logged('template.upload', (req) => ({ subject: templateFilename(path.basename(req.file!.originalname)) })), async (req, res) => {
  try {
    await withUpload(req, async (file) => {
      const { storageDirId, name, overwrite } = req.body as Record<string, unknown>;
      const filename = templateFilename(file.name);
      const dir = await storageDirService.pickDir('templates', storageDirId);
      await accept(file.path, dir, filename, name, isTrue(overwrite));
      res.json({ filename, storageDirId: dir.id });
    });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

templatesRouter.post('/download', async (req, res) => {
  try {
    const { url: rawUrl, filename: wanted, name, storageDirId, overwrite } = req.body as Record<string, unknown>;
    const { url, name: fromUrl } = await checkUrl(rawUrl);
    const filename = templateFilename((typeof wanted === 'string' && wanted.trim()) || fromUrl || `template-${Date.now()}`);
    const dir = await storageDirService.pickDir('templates', storageDirId);
    // Refused now rather than after the hour it takes to arrive, and looked at again then.
    const dest = await storageService.destinationFor('templates', dir, filename, isTrue(overwrite));
    if (isTrue(overwrite)) await assertTemplateFree(dest, 'replaced');
    const jobId = downloads.start(url, path.dirname(dest), filename, async (arrived) => {
      await accept(arrived, dir, filename, name, isTrue(overwrite));
      return filename;
    });
    res.json({ jobId, filename, storageDirId: dir.id });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

templatesRouter.get('/download', (_req, res) => {
  res.json({ downloads: downloads.running() });
});

templatesRouter.get('/download/:jobId', (req, res) => {
  try {
    res.json(downloads.get(req.params.jobId));
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

templatesRouter.delete('/download/:jobId', (req, res) => {
  try {
    downloads.cancel(req.params.jobId);
    res.json({ ok: true });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

// Move a template to a different storage dir. A disk built on it looks for it by
// its whole path, so one that is in use stays where it is. `anyway=true`, here and in a delete,
// passes over disks of VMs this host doesn't know: they may mean a file of their own host's.
templatesRouter.post('/:filename/move', logged('template.move', named, ({ from, to }) => `From "${(from as StorageDir).name}" to "${(to as StorageDir).name}"`), async (req, res) => {
  try {
    const filename = validateFilename(req.params.filename);
    const { storageDirId } = req.body as { storageDirId?: unknown };
    if (typeof storageDirId !== 'string' || !storageDirId) throw badRequest('storageDirId is required');
    const from = folderOf(req);
    const file = await storageService.resolveTemplatePath(filename, from);
    const { fromDir, toDir } = await storageService.moveTemplate(filename, from, storageDirId, () => assertTemplateFree(file, 'moved', { anyway: isTrue(req.query.anyway) }));
    res.json({ ok: true, filename, from: { id: fromDir.id, name: fromDir.name }, to: { id: toDir.id, name: toDir.name } });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

templatesRouter.patch('/:filename', logged('template.rename', (req) => ({ ...named(req), output: `Shown as "${String((req.body as { name?: unknown }).name).trim()}"` })), async (req, res) => {
  try {
    const filename = validateFilename(req.params.filename);
    const { name } = req.body as { name?: unknown };
    if (typeof name !== 'string' || !name.trim()) throw badRequest('name is required');
    await storageService.setTemplateDisplayName(filename, folderOf(req), name.trim());
    res.json({ ok: true });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

templatesRouter.delete('/:filename', logged('template.delete', named), async (req, res) => {
  try {
    const filename = validateFilename(req.params.filename);
    const from = folderOf(req);
    await assertTemplateFree(await storageService.resolveTemplatePath(filename, from), 'deleted', { anyway: isTrue(req.query.anyway) });
    await storageService.deleteTemplate(filename, from);
    // If that delete emptied the templates directory, clear the starter-set
    // dismissal so the card resurfaces on the next page load — handy for
    // someone wiping their templates and starting over.
    const { templates, unavailable } = await storageService.listTemplates();
    if (templates.length === 0 && unavailable.length === 0) {
      await saveUserSettings({ templateSetDismissed: false }).catch((err: unknown) => {
        console.warn(`[templates] Could not bring the starter set back: ${failureOf(err).error}`);
      });
    }
    res.json({ ok: true });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});
