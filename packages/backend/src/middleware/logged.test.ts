import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { logged, type About } from './logged.js';

type Asked = Parameters<typeof logged>;

/** What gets written when a route with `about` in front of it answers like this. */
async function filed(status: number, body: unknown, about: Asked[1] = () => ({ subject: 'web' }), then?: Asked[2]): Promise<unknown[]> {
  const write = vi.fn();
  const sent: unknown[] = [];
  const res = { statusCode: 200, json(answer: unknown) { sent.push(answer); return res; } } as unknown as Response;
  const next = vi.fn();
  await logged('template.delete', about, then, write)({} as Request, res, next);
  expect(next).toHaveBeenCalledOnce();
  res.statusCode = status;
  res.json(body);
  expect(sent).toEqual([body]);
  return write.mock.calls.map(([entry]) => { const { durationMs, ...rest } = entry as { durationMs: number }; expect(durationMs).toBeGreaterThanOrEqual(0); return rest; });
}

describe('logged', () => {
  it('files what was done, with what was known before and what the answer says', async () => {
    const about = (): About => ({ subject: 'web', subjectUuid: 'u', output: 'From here' });
    expect(await filed(200, { to: 'SAN' }, about, ({ to }) => `to ${to as string}`)).toEqual([
      { type: 'template.delete', subject: 'web', subjectUuid: 'u', status: 'success', output: 'From here\nto SAN' },
    ]);
    expect(await filed(200, { ok: true })).toEqual([{ type: 'template.delete', subject: 'web', status: 'success', output: undefined }]);
  });

  it('files what failed with the reason, and not what the answer would have said', async () => {
    const then = vi.fn(() => 'never');
    expect(await filed(409, { error: 'It is in use.' }, undefined, then)).toEqual([{ type: 'template.delete', subject: 'web', status: 'error', output: 'It is in use.' }]);
    expect(then).not.toHaveBeenCalled();
  });

  it('files neither a request that makes no sense nor one answered with a question', async () => {
    expect(await filed(400, { error: 'name is required' })).toEqual([]);
    expect(await filed(409, { error: 'Two are built on it.', requiresCascade: true })).toEqual([]);
    expect(await filed(409, { error: 'It may be in use.', anyway: true })).toEqual([]);
  });

  it('files nothing where there is nothing to tell, and does the work all the same', async () => {
    expect(await filed(200, { ok: true }, () => null)).toEqual([]);
  });

  it('says so if the name could not be looked up', async () => {
    expect(await filed(200, { ok: true }, async () => { throw new Error('libvirt is away'); })).toEqual([{ type: 'template.delete', subject: 'unknown', status: 'success', output: undefined }]);
  });

  it('answers as the route does if there are no words for the answer, as the work is done by then', async () => {
    const then = ({ dir }: Record<string, unknown>) => (dir as { name: string }).name;
    expect(await filed(200, { ok: true }, () => ({ subject: 'web', output: 'From here' }), then)).toEqual([{ type: 'template.delete', subject: 'web', status: 'success', output: 'From here' }]);
  });
});
