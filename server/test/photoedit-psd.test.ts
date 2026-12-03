import { describe, expect, it } from 'vitest';
import { artboardDoc, type Artboard } from '../../web/src/photoedit/artboards.js';
import { makeGroup } from '../../web/src/photoedit/model.js';
import { gradEnds, gradStops, insetSubs, neutralizeEnum, parseFontName, psdAdjust, psdBlend, psdColor, psdEffects, psdFill, psdSubs, simplePaths } from '../../web/src/photoedit/psd-map.js';

const none = () => {};

describe('PHOTOEDIT PSD mapping', () => {
  it('reads PostScript font names', () => {
    expect(parseFontName('Assistant-ExtraBold')).toEqual({ family: 'Assistant', weight: 800, italic: false });
    expect(parseFontName('Arial-BoldItalicMT')).toEqual({ family: 'Arial', weight: 700, italic: true });
    expect(parseFontName('ArialMT').family).toBe('Arial');
    expect(parseFontName('OpenSans-SemiBold')).toEqual({ family: 'Open Sans', weight: 600, italic: false });
    expect(parseFontName('Heebo-Light').weight).toBe(300);
  });

  it('converts every colour model', () => {
    expect(psdColor({ r: 255, g: 0, b: 16 })).toBe('#ff0010');
    expect(psdColor({ fr: 1, fg: 0, fb: 0 })).toBe('#ff0000');
    expect(psdColor({ h: 1 / 3, s: 1, b: 1 })).toBe('#00ff00');
    expect(psdColor({ c: 0, m: 255, y: 255, k: 0 })).toBe('#ff0000');
    expect(psdColor({ l: 1, a: 0, b: 0 })).toMatch(/^#f[a-f]f[a-f]f[a-f]$/);
    expect(psdColor({ k: 128 })).toBe('#808080');
  });

  it('maps blend modes and reports the approximate ones', () => {
    const w: string[] = [];
    expect(psdBlend('soft light', none)).toBe('soft-light');
    expect(psdBlend('pass through', none)).toBe('normal');
    expect(psdBlend('linear dodge', (x) => w.push(x))).toBe('screen');
    expect(w).toHaveLength(1);
  });

  it('maps paths, refuses boolean cuts and insets strokes', () => {
    const knot = (x: number, y: number) => ({ linked: false, points: [x - 1, y, x, y, x + 1, y] });
    const path = { open: false, fillRule: 'non-zero' as const, knots: [knot(0, 0), knot(10, 0), knot(10, 20)] };
    const s = psdSubs([path]);
    expect(s[0].closed).toBe(true);
    expect(s[0].pts[1]).toMatchObject({ x: 10, y: 0, ix: 9, ox: 11 });
    expect(simplePaths({ paths: [path] })).toBe(true);
    expect(simplePaths({ paths: [path, { ...path, operation: 'subtract' }] })).toBe(false);
    expect(insetSubs(s, { x: 0, y: 0, w: 10, h: 20 }, 1)[0].pts[2]).toMatchObject({ x: 9, y: 19 });
  });

  it('keeps simple fills editable and refuses complex gradients', () => {
    const stop = (location: number, r: number) => ({ color: { r, g: 0, b: 0 }, location, midpoint: 0.5 });
    expect(psdFill({ type: 'color', color: { r: 0, g: 0, b: 255 } })?.color).toBe('#0000ff');
    const g = { type: 'solid' as const, name: '', smoothness: 1, colorStops: [stop(0, 0), stop(1, 255)], opacityStops: [], style: 'linear' as const, reverse: true, angle: 45 };
    expect(psdFill(g as never)).toEqual({ type: 'linear', color: '#ff0000', color2: '#000000', angle: 45 });
    expect(psdFill({ ...g, colorStops: [stop(0, 0), stop(0.5, 9), stop(1, 255)] } as never)).toBeNull();
    expect(gradEnds({ type: 'noise' })).toBeNull();
  });

  it('maps effects: global light, centred stroke, disabled', () => {
    const px = (value: number) => ({ units: 'Pixels' as const, value });
    const e = { dropShadow: [{ enabled: true, useGlobalLight: true, size: px(8), distance: px(5), opacity: 0.4, color: { r: 0, g: 0, b: 0 } }], stroke: [{ enabled: true, size: px(6), position: 'center' as const, color: { r: 255, g: 0, b: 0 } }], bevel: { enabled: true } };
    const w: string[] = [];
    const fx = psdEffects(e as never, 90, (x) => w.push(x));
    expect(fx.shadow).toMatchObject({ on: true, angle: 90, blur: 8, distance: 5, opacity: 0.4 });
    expect(fx.stroke).toMatchObject({ on: true, width: 6, pos: 'center', color: '#ff0000' });
    expect(w).toEqual(['Bevel & Emboss']);
    expect(psdEffects({ ...e, disabled: true } as never, 90, none).shadow.on).toBe(false);
  });

  it('keeps spread, stroke position and every colour of a gradient overlay', () => {
    const px = (value: number) => ({ units: 'Pixels' as const, value });
    const c = (location: number, r: number, midpoint = 0.5) => ({ color: { r, g: 0, b: 0 }, location, midpoint });
    const gradient = { type: 'solid', colorStops: [c(0, 0), c(0.5, 255), c(1, 0)], opacityStops: [{ location: 0, opacity: 1 }, { location: 1, opacity: 0 }] };
    const w: string[] = [];
    const fx = psdEffects({
      dropShadow: [{ enabled: true, angle: 90, size: px(32), choke: px(28), color: { r: 0, g: 0, b: 0 } }],
      stroke: [{ enabled: true, size: px(4), position: 'inside', color: { r: 0, g: 0, b: 0 } }],
      gradientOverlay: [{ enabled: true, type: 'radial', angle: 4, scale: 1.5, gradient }],
    } as never, 90, (x) => w.push(x));
    expect(fx.shadow.spread).toBeCloseTo(0.28);
    expect(fx.stroke).toMatchObject({ width: 4, pos: 'inside' });
    expect(fx.gradient).toMatchObject({ style: 'radial', scale: 1.5, stops: [[0, '#000000', 1], [0.5, '#ff0000', 0.5], [1, '#000000', 0]] });
    expect(w).toEqual([]);
    // שני צבעים באותה נקודה נשארים בסדר שלהם, וסדר הפוך משקף את המיקומים
    expect(gradStops({ colorStops: [c(0, 255), c(0, 16), c(1, 0)] })).toEqual([[0, '#ff0000', 1], [0, '#100000', 1], [1, '#000000', 1]]);
    expect(gradStops({ colorStops: [c(0, 255), c(0.25, 16), c(1, 0)] }, true).map((s) => s[0])).toEqual([0, 0.75, 1]);
    expect(gradStops({ colorStops: [c(0, 0), c(1, 254, 0.2)] })).toEqual([[0, '#000000', 1], [0.2, '#7f0000', 1], [1, '#fe0000', 1]]);
  });

  it('replaces only the unknown enum value inside an effect', () => {
    const raw = (s: string) => [...s].map((ch) => ch.charCodeAt(0));
    const b = new Uint8Array([1, ...raw('BlnM'), 0, 0, 0, 0, ...raw('fdiv'), ...raw('BlnM'), 0, 0, 0, 0, ...raw('Mltp'), ...raw('fdiv')]);
    expect(neutralizeEnum(b, 'BlnM', 'fdiv', 'Nrml')).toBe(1);
    expect(String.fromCharCode(...b.subarray(9, 13))).toBe('Nrml');
    expect(String.fromCharCode(...b.subarray(21, 25))).toBe('Mltp');
    expect(String.fromCharCode(...b.subarray(25, 29))).toBe('fdiv');
  });

  it('maps adjustments and skips unsupported ones', () => {
    const lv = { shadowInput: 10, highlightInput: 240, shadowOutput: 0, highlightOutput: 255, midtoneInput: 1.2 };
    expect(psdAdjust({ type: 'levels', channels: [lv] } as never, none)?.p).toEqual({ inBlack: 10, inWhite: 240, gamma: 1.2, outBlack: 0, outWhite: 255 });
    expect(psdAdjust({ type: 'curves', channels: [[{ input: 0, output: 20 }, { input: 255, output: 255 }]] }, none)?.p.rgb).toEqual([[0, 20], [255, 255]]);
    expect(psdAdjust({ type: 'photo filter' }, none)).toBeNull();
  });

  it('moves vector masks together with an exported artboard', () => {
    const a = (x: number, y: number) => ({ x, y, ix: x, iy: y, ox: x, oy: y, smooth: false });
    const g = Object.assign(makeGroup([], 'g'), { vmask: { enabled: true, subs: [{ closed: true, pts: [a(1010, 520), a(1110, 520), a(1110, 620)] }] } });
    const ab = Object.assign(makeGroup([g], 'ab'), { artboard: { x: 1000, y: 500, w: 300, h: 300, bg: 'transparent' } }) as unknown as Artboard;
    const d = artboardDoc({ id: 'd', name: 'n', width: 2000, height: 1000, layers: [ab], guides: { v: [], h: [] }, selection: null, fonts: [] } as never, ab);
    const out = (d.layers[0] as Artboard).children[0].vmask!;
    expect(out.subs[0].pts.map((p) => [p.x, p.y, p.ix])).toEqual([[10, 20, 10], [110, 20, 110], [110, 120, 110]]);
    expect(g.vmask.subs[0].pts[0].x).toBe(1010);
  });
});
