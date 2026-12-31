import { describe, expect, it } from 'vitest';
import { byLine, terminalText } from './terminalText.js';

describe('terminalText', () => {
  it('leaves the colours out', () => {
    expect(terminalText('\x1b[0;32m[✓]\x1b[0m Build complete\n\x1b[1m\x1b[0;32m  Update complete.\x1b[0m\n')).toBe('[✓] Build complete\n  Update complete.\n');
  });

  it('leaves everything else as it is', () => {
    expect(terminalText('  [1/3] 50% [====>    ]\n')).toBe('  [1/3] 50% [====>    ]\n');
  });
});

describe('byLine', () => {
  it('waits for the end of a line, wherever it was cut', () => {
    const got: string[] = [];
    const take = byLine((text) => got.push(text));
    for (const chunk of ['\x1b[0;', '32mfirst\x1b[', '0m\nsecond', '\nthi']) take(chunk);
    expect(got).toEqual(['first\n', 'second\n']);
  });
});
