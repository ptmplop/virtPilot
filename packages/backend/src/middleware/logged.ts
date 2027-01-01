import type { Request, RequestHandler } from 'express';
import { appendLog, type LogEntry, type LogType } from '../services/logService.js';

type Entry = Omit<LogEntry, 'id' | 'timestamp'>;
export interface About { subject: string; subjectUuid?: string; output?: string }

/**
 * Files what a route does in the activity log as it answers. For the routes with nothing to tell but that:
 * those of VMs and networks write their own entries, with the commands that ran.
 *
 * `about` is asked before the work, as what gets deleted has no name to look up afterwards, and null files nothing.
 * `then` words the answer, for what only that says.
 */
export function logged(
  type: LogType,
  about: (req: Request) => About | null | Promise<About | null>,
  then?: (answer: Record<string, unknown>) => string,
  write: (entry: Entry) => unknown = appendLog,
): RequestHandler {
  return async (req, res, next) => {
    const start = Date.now();
    // A name that can't be looked up is no reason to refuse the work, nor to keep quiet about it.
    const what = await Promise.resolve().then(() => about(req)).catch((): About => ({ subject: 'unknown' }));
    if (what) {
      const json = res.json.bind(res);
      // Nor is an answer that can't be put into words: the work is done by then, and must not be reported as failed.
      const words = (answer: Record<string, unknown>) => { try { return then?.(answer); } catch { return undefined; } };
      res.json = (body: unknown) => {
        const answer = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
        // A request that makes no sense was never an attempt at anything, and one answered with a question isn't over.
        const asks = answer.anyway === true || answer.requiresCascade === true;
        if (res.statusCode !== 400 && !asks) {
          const failed = res.statusCode > 400;
          const output = failed ? String(answer.error ?? '') : [what.output, words(answer)].filter(Boolean).join('\n');
          void write({ type, ...what, status: failed ? 'error' : 'success', output: output || undefined, durationMs: Date.now() - start });
        }
        return json(body);
      };
    }
    next();
  };
}
