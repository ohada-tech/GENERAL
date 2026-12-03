import { describe, expect, it } from 'vitest';
import { sanitizeRuns, setRunStyle, shiftRuns, splitRuns, visualOrder } from '../../web/src/photoedit/runs.js';

const style = { family: 'Assistant', weight: 700, italic: false, color: '#000000', underline: false } as never;

describe('PHOTOEDIT text runs', () => {
  it('styles a range, merges neighbours and drops values equal to the layer style', () => {
    const l = { text: 'מבצע גדול היום', style, runs: undefined };
    const a = setRunStyle(l, 5, 9, { color: '#ff0000' });
    expect(a).toEqual([{ s: 5, e: 9, color: '#ff0000' }]);
    expect(setRunStyle({ ...l, runs: a }, 9, 14, { color: '#ff0000' })).toEqual([{ s: 5, e: 14, color: '#ff0000' }]);
    expect(setRunStyle({ ...l, runs: a }, 0, 14, { color: '#000000' })).toEqual([]);
    expect(splitRuns({ style, runs: a }, 0, 14)).toEqual([[0, 5], [5, 9], [9, 14]]);
  });

  it('keeps runs attached to their characters while typing', () => {
    const r = [{ s: 5, e: 9, color: '#f00' }];
    expect(shiftRuns(r, 'מבצע גדול היום', 'XXמבצע גדול היום')).toEqual([{ s: 7, e: 11, color: '#f00' }]);
    expect(shiftRuns(r, 'מבצע גדול היום', 'מבצע גדולX היום')).toEqual([{ s: 5, e: 10, color: '#f00' }]);
    expect(shiftRuns(r, 'מבצע גדול היום', 'מבצע  היום')).toEqual([]);
    expect(shiftRuns(r, 'מבצע גדול היום', '')).toEqual([]);
    expect(shiftRuns([{ s: 10, e: 14, color: '#f00' }], 'מבצע גדול היום', 'שלח')).toEqual([]);
    expect(shiftRuns([{ s: 0, e: 4, color: '#f00' }], 'מבצע גדול', 'שלום')).toEqual([{ s: 0, e: 4, color: '#f00' }]);
  });

  it('orders mixed Hebrew/English segments visually', () => {
    const line = 'קנו Buy Now עכשיו';
    const ord = visualOrder(line, [[0, 8], [8, 11], [11, 17]], 'rtl').map((g) => line.slice(g.a, g.b));
    expect(ord).toEqual([' עכשיו', 'Buy ', 'Now', 'קנו ']);
  });

  it('drops broken runs from a saved file', () => {
    expect(sanitizeRuns([{ s: 0, e: 3, color: 5 }, { s: 2, e: 99, weight: 800 }, null], 6)).toEqual([{ s: 3, e: 6, weight: 800 }]);
    expect(sanitizeRuns('x', 6)).toEqual([]);
  });
});
