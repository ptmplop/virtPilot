import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { LOG_TYPES } from './logService.js';

describe('the names of what is in the activity log', () => {
  const page = fs.readFileSync(path.join(__dirname, '../../../frontend/src/pages/Logs.tsx'), 'utf8');

  it('are on the page for each of them', () => {
    expect(LOG_TYPES.filter((type) => !page.includes(`  '${type}': '`))).toEqual([]);
  });

  it('each belong to one of the filter\'s groups', () => {
    const prefixes = [...page.matchAll(/prefixes: \[([^\]]+)\]/g)].flatMap((m) => m[1].split(',').map((p) => p.trim().replace(/'/g, '')));
    expect(prefixes.length).toBeGreaterThan(4);
    expect(LOG_TYPES.filter((type) => prefixes.filter((p) => type.startsWith(p)).length !== 1)).toEqual([]);
  });
});
