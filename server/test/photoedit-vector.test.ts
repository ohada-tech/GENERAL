import { describe, expect, it } from 'vitest';
import { areaOf, pathfinder } from '../../web/src/photoedit/pathfinder.js';
import { maskToSubs, splitByColor, textColors } from '../../web/src/photoedit/outlines.js';
import { normHex } from '../../web/src/photoedit/vector-mode.js';
import { anchor, bez, segCount, segment, type SubPath } from '../../web/src/photoedit/paths.js';

const rect = (x: number, y: number, w: number, h: number): SubPath[] => [{ closed: true, pts: [anchor(x, y), anchor(x + w, y), anchor(x + w, y + h), anchor(x, y + h)] }];
/** עיגול מארבע קשתות בזייה */
const circle = (cx: number, cy: number, r: number): SubPath[] => {
  const k = r * 0.5522847498;
  const A = (x: number, y: number, ix: number, iy: number, ox: number, oy: number) => ({ x, y, ix, iy, ox, oy, smooth: true });
  return [{ closed: true, pts: [
    A(cx + r, cy, cx + r, cy - k, cx + r, cy + k), A(cx, cy + r, cx + k, cy + r, cx - k, cy + r),
    A(cx - r, cy, cx - r, cy + k, cx - r, cy - k), A(cx, cy - r, cx - k, cy - r, cx + k, cy - r),
  ] }];
};

describe('PHOTOEDIT vector mode: Pathfinder', () => {
  const a = rect(0, 0, 100, 100), b = rect(50, 0, 100, 100);

  it('Unite / Minus Front / Intersect / Exclude give the right areas', async () => {
    expect(await areaOf(await pathfinder('unite', [a, b]))).toBeCloseTo(15000, 0);
    expect(await areaOf(await pathfinder('minus', [a, b]))).toBeCloseTo(5000, 0);
    expect(await areaOf(await pathfinder('intersect', [a, b]))).toBeCloseTo(5000, 0);
    expect(await areaOf(await pathfinder('exclude', [a, b]))).toBeCloseTo(10000, 0);
  });

  it('Minus Front removes every front shape from the back one', async () => {
    const c = rect(0, 60, 40, 40);
    expect(await areaOf(await pathfinder('minus', [a, b, c]))).toBeCloseTo(5000 - 1600, 0);
  });

  it('keeps curves as curves (no flattening) and leaves a hole for a ring', async () => {
    const out = await pathfinder('unite', [a, circle(100, 50, 40)]);
    expect(out).toHaveLength(1);
    expect(out[0].pts.some((p) => p.ix !== p.x || p.ox !== p.x || p.iy !== p.y || p.oy !== p.y)).toBe(true);
    expect(out[0].pts.length).toBeLessThan(12);
    const ring = await pathfinder('minus', [circle(0, 0, 50), circle(0, 0, 20)]);
    expect(ring).toHaveLength(2);
    expect(await areaOf(ring)).toBeCloseTo(Math.PI * (2500 - 400), -1);
  });

  it('returns nothing when shapes do not overlap', async () => {
    expect(await pathfinder('intersect', [a, rect(300, 300, 10, 10)])).toEqual([]);
  });
});

describe('PHOTOEDIT vector mode: outlines and brand colors', () => {
  it('splits text pixels by run color, anti-aliased edge goes to the nearest', () => {
    // 4 פיקסלים: אדום, כחול, שקוף, כמעט אדום
    const px = [255, 0, 0, 255, 0, 0, 255, 255, 0, 0, 0, 0, 230, 20, 10, 200];
    const [red, blue] = splitByColor(px, 4, ['#ff0000', '#0000ff']);
    expect([...red]).toEqual([255, 0, 0, 255]);
    expect([...blue]).toEqual([0, 255, 0, 0]);
  });

  it('traces glyph-like masks into smooth curves (no runaway handles)', () => {
    // טבעת (O) ברזולוציה של Create Outlines: הסבולת הקודמת (0.6) הניבה סטייה של 67 פיקסלים וידיות פרועות
    const W = 800, H = 800, m = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const d = Math.hypot(x + 0.5 - 400, y + 0.5 - 400); if (d < 300 && d > 150) m[y * W + x] = 255; }
    const subs = maskToSubs(m, W, H);
    expect(subs).toHaveLength(2);
    let err = 0, anchors = 0;
    for (const s of subs) {
      anchors += s.pts.length;
      for (let i = 0; i < segCount(s); i++) {
        const [a, b, c, d] = segment(s, i);
        for (let t = 0; t <= 1; t += 0.05) { const q = bez(a, b, c, d, t); const r = Math.hypot(q.x - 400, q.y - 400); err = Math.max(err, Math.min(Math.abs(r - 300), Math.abs(r - 150))); }
      }
    }
    expect(err).toBeLessThan(1.5);
    expect(anchors).toBeLessThan(200);
  });

  it('keeps every handle inside the traced shape (no overshoot lines)', () => {
    // הגליף "ם" (Assistant 700, 600px) כפי שצויר בדפדפן: אורך ריצות לכל שורה (כבוי, דולק, כבוי...), n* = חזרה
    const GLYPH = '217*;52,189;51,207;51,213;51,218;51,222;51,226;51,230;51,233;51,236;51,238;51,241;51,243;51,245;51,247;51,249;51,251;51,252;51,254;51,255;51,256;51,258;51,259;51,260;51,261;51,263;51,264;51,265;51,266;51,267;51,268;2*51,269;51,270;51,271;51,272;2*51,273;51,274;51,275;2*51,276;51,277;2*51,278;2*51,279;51,280;2*51,281;2*51,282;2*51,283;3*51,284;2*51,285;3*51,286;3*51,287;2*51,288;51,87,90,111;51,87,94,108;51,87,98,104;51,87,100,102;51,87,102,100;51,87,104,99;51,87,105,98;51,87,107,96;51,87,108,95;51,87,109,95;51,87,110,94;51,87,111,93;51,87,112,92;51,87,113,91;2*51,87,114,91;2*51,87,115,90;2*51,87,116,89;3*51,87,117,89;4*51,87,118,88;3*51,87,119,87;2*51,87,119,88;180*51,87,120,87;65*51,294;200*';
    const gw = 520, rows: number[][] = [];
    for (const part of GLYPH.split(';')) { const [n, r] = part.includes('*') ? part.split('*') : ['1', part]; for (let i = 0; i < Number(n); i++) rows.push(r ? r.split(',').map(Number) : []); }
    const gm = new Uint8Array(gw * rows.length);
    rows.forEach((r, y) => { let x = 0; r.forEach((len, k) => { if (k % 2 === 1) gm.fill(255, y * gw + x, y * gw + x + len); x += len; }); });

    // בדפדפן, החור של "ם" קיבל ידית באורך 2,200 פיקסלים על קו ישר והעקומה ציירה קו אל מחוץ למסמך
    const W = 400, H = 400;
    const shapes: Array<(x: number, y: number) => boolean> = [
      (x, y) => x > 60 && x < 340 && y > 60 && y < 340 && !(x > 110 && x < 290 && y > 110 && y < 300),
      (x, y) => y > 50 && y < 350 && Math.abs(x - 200) < (y - 50) * 0.6,
      (x, y) => { const u = (x - 200) * 0.94 + (y - 200) * 0.34, v = -(x - 200) * 0.34 + (y - 200) * 0.94; return Math.abs(u) < 150 && Math.abs(v) < 40; },
      (x, y) => (x > 40 && x < 360 && y > 180 && y < 196) || (x > 192 && x < 207 && y > 40 && y < 360),
    ];
    const masks: Array<[Uint8Array, number, number]> = [[gm, gw, rows.length]];
    for (const inside of shapes) {
      const m = new Uint8Array(W * H);
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (inside(x + 0.5, y + 0.5)) m[y * W + x] = 255;
      masks.push([m, W, H]);
    }
    for (const [m, mw, mh] of masks) {
      const subs = maskToSubs(m, mw, mh);
      expect(subs.length).toBeGreaterThan(0);
      for (const s of subs) {
        const xs = s.pts.map((p) => p.x), ys = s.pts.map((p) => p.y);
        const [x0, x1, y0, y1] = [Math.min(...xs) - 3, Math.max(...xs) + 3, Math.min(...ys) - 3, Math.max(...ys) + 3];
        for (const p of s.pts) for (const [hx, hy] of [[p.ix, p.iy], [p.ox, p.oy]]) {
          expect(hx).toBeGreaterThanOrEqual(x0); expect(hx).toBeLessThanOrEqual(x1);
          expect(hy).toBeGreaterThanOrEqual(y0); expect(hy).toBeLessThanOrEqual(y1);
        }
      }
    }
  });

  it('lists each text color once', () => {
    expect(textColors({ style: { color: '#0A2540' } as never, runs: [{ s: 0, e: 2, color: '#ff0000' }, { s: 3, e: 4, color: '#0a2540' }, { s: 5, e: 6, weight: 800 }] })).toEqual(['#0a2540', '#ff0000']);
  });

  it('normalizes HEX input', () => {
    expect(normHex('0A2540')).toBe('#0a2540');
    expect(normHex('#fc0')).toBe('#ffcc00');
    expect(normHex('blue')).toBeNull();
  });
});
