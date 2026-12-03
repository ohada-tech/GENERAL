import { describe, expect, it } from 'vitest';
import { gradEnds, insetSubs, parseFontName, psdAdjust, psdBlend, psdColor, psdEffects, psdFill, psdSubs, simplePaths } from '../../web/src/photoedit/psd-map.js';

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
    expect(fx.stroke).toMatchObject({ on: true, width: 3, color: '#ff0000' });
    expect(w).toEqual(['Bevel & Emboss']);
    expect(psdEffects({ ...e, disabled: true } as never, 90, none).shadow.on).toBe(false);
  });

  it('maps adjustments and skips unsupported ones', () => {
    const lv = { shadowInput: 10, highlightInput: 240, shadowOutput: 0, highlightOutput: 255, midtoneInput: 1.2 };
    expect(psdAdjust({ type: 'levels', channels: [lv] } as never, none)?.p).toEqual({ inBlack: 10, inWhite: 240, gamma: 1.2, outBlack: 0, outWhite: 255 });
    expect(psdAdjust({ type: 'curves', channels: [[{ input: 0, output: 20 }, { input: 255, output: 255 }]] }, none)?.p.rgb).toEqual([[0, 20], [255, 255]]);
    expect(psdAdjust({ type: 'photo filter' }, none)).toBeNull();
  });
});
