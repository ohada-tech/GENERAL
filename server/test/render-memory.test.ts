import { describe, expect, it } from 'vitest';
import { buildRenderPlan } from '../src/services/render.js';

const input = (n: number) => ({
  clips: Array.from({ length: n }, (_, i) => ({ path: `/m/c${i}.mp4`, durationSec: 2.5 })),
  voice: '/m/v.mp3',
  music: '/m/m.mp3',
  width: 1080,
  height: 1920,
  output: '/m/final.mp4',
});
const inputs = (args: string[]) => args.filter((a) => a === '-i').length;

describe('final video assembly on the small server', () => {
  it('opens one clip at a time, however many shots there are', () => {
    const p = buildRenderPlan(input(40), 90, '/w');
    expect(p.parts).toHaveLength(40);
    for (const x of p.parts) {
      expect(inputs(x.args)).toBe(1);
      expect(x.args).toContain('-threads');
    }
    expect(inputs(p.join)).toBe(3);
    expect(p.join[p.join.indexOf('-c:v') + 1]).toBe('copy');
  });

  it('keeps the whole narration: the last frame is held until it ends', () => {
    const p = buildRenderPlan(input(4), 14, '/w');
    expect(p.total).toBeCloseTo(14.4);
    expect(p.parts[3]!.args.join(' ')).toContain('tpad=stop_mode=clone:stop_duration=4.40');
    expect(p.parts[2]!.args.join(' ')).not.toContain('tpad');
  });

  it('works without sound, and quotes file names in the list', () => {
    const p = buildRenderPlan({ ...input(2), voice: null, music: null }, null, "/it's");
    expect(p.join).toContain('-an');
    expect(p.join).not.toContain('-filter_complex');
    expect(p.listText).toContain("it'\\''s");
  });
});
