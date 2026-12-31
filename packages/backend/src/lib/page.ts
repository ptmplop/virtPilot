// Whether what is being done now is for a page that somebody is waiting to see.

import { AsyncLocalStorage } from 'async_hooks';
import type { NextFunction, Request, Response } from 'express';

const page = new AsyncLocalStorage<true>();

/** The browser gives up on a page after 30 seconds, and asks for it again. Anything it was told to do has the time that takes. */
export function noteWhatIsAPage(req: Request, _res: Response, next: NextFunction): void {
  if (req.method === 'GET') page.run(true, next);
  else next();
}

export const forAPage = <T>(work: () => T): T => page.run(true, work);
export const isForAPage = (): boolean => page.getStore() === true;
