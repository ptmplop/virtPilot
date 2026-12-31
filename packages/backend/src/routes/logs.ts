import { Router } from 'express';
import * as logService from '../services/logService.js';
import { sendFailure } from '../lib/httpError.js';

export const logsRouter = Router();

logsRouter.get('/', async (_req, res) => {
  try {
    const logs = await logService.getLogs();
    res.json({ logs });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});

logsRouter.delete('/', async (_req, res) => {
  try {
    await logService.clearLogs();
    res.json({ ok: true });
  } catch (err: unknown) {
    sendFailure(res, err);
  }
});
