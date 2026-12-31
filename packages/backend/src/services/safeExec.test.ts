import { describe, expect, it } from 'vitest';
import { run } from './safeExec.js';

describe('a host command', () => {
  // `cat` reads what it is given until the end, as a tool does that has asked a question.
  it('that asks something gets no answer, instead of waiting for one for ever', async () => {
    expect(await run('cat', [], { timeout: 4_000 })).toBe('');
  });

  it('that isn\'t there is an error of its caller\'s, and nobody else\'s', async () => {
    await expect(run('/no/such/tool', [])).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
