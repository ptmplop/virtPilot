import { describe, expect, it } from 'vitest';
import { takenFor } from './insideSnapshots.js';

describe('takenFor', () => {
  const inside = [{ id: '1', name: '2', memory: 0 }, { id: '2', name: 'before', memory: 0 }, { id: '3', name: '3', memory: 0 }];

  it('finds the snapshot whose number is the name of another', () => {
    expect(takenFor('2', inside)?.name).toBe('before');
  });

  it('has nothing against a name that is no number, or is its own', () => {
    expect(takenFor('before', inside)).toBeUndefined();
    expect(takenFor('3', inside)).toBeUndefined();
    expect(takenFor('4', inside)).toBeUndefined();
  });
});
