/** ייבוא PSD — מיפויים טהורים (בלי DOM): צבע, מצב מיזוג, פונט, נתיבים, התאמות ואפקטים */
import type { AdjustmentLayer, BezierPath, BlendMode as PsdBlend, Color, LayerEffectsInfo, LayerVectorMask, VectorContent } from 'ag-psd';
import type { AdjustKind, BlendMode, Effects, Fill, GradStop } from './model';
import { defaultEffects, hsvToRgb, rgbToHex } from './model';
import type { SubPath } from './paths';

/** אוסף מה שלא הומר במדויק: סוג → כמה שכבות */
export type Warn = (what: string) => void;

export function psdColor(c: Color | undefined, fallback = '#000000'): string {
  if (!c) return fallback;
  const v = c as unknown as Record<string, number>;
  if ('r' in v) return rgbToHex(v.r, v.g, v.b);
  if ('fr' in v) return rgbToHex(v.fr * 255, v.fg * 255, v.fb * 255);
  if ('h' in v) { const [r, g, b] = hsvToRgb((((v.h % 1) + 1) % 1) * 360, v.s, v.b); return rgbToHex(r, g, b); }
  if ('c' in v) { const k = 1 - v.k / 255; return rgbToHex(255 * (1 - v.c / 255) * k, 255 * (1 - v.m / 255) * k, 255 * (1 - v.y / 255) * k); }
  if ('l' in v) return rgbToHex(...labToRgb(v.l * 100, v.a * 128, v.b * 128));
  if ('k' in v) return rgbToHex(v.k, v.k, v.k);
  return fallback;
}

function labToRgb(L: number, a: number, b: number): [number, number, number] {
  const fy = (L + 16) / 116, f = (t: number) => (t ** 3 > 0.008856 ? t ** 3 : (t - 16 / 116) / 7.787);
  const X = 0.9505 * f(fy + a / 500), Y = f(fy), Z = 1.089 * f(fy - b / 200);
  const g = (u: number) => 255 * (u <= 0.0031308 ? 12.92 * u : 1.055 * Math.pow(Math.max(0, u), 1 / 2.4) - 0.055);
  return [g(3.2406 * X - 1.5372 * Y - 0.4986 * Z), g(-0.9689 * X + 1.8758 * Y + 0.0415 * Z), g(0.0557 * X - 0.204 * Y + 1.057 * Z)];
}

const NEAR: Record<string, BlendMode> = {
  'dissolve': 'normal', 'linear burn': 'color-burn', 'darker color': 'darken', 'linear dodge': 'screen', 'lighter color': 'lighten',
  'vivid light': 'hard-light', 'linear light': 'hard-light', 'pin light': 'hard-light', 'hard mix': 'hard-light', 'subtract': 'difference', 'divide': 'color-dodge',
};
const SAME = new Set(['normal', 'multiply', 'screen', 'overlay', 'darken', 'lighten', 'color dodge', 'color burn', 'hard light', 'soft light', 'difference', 'exclusion', 'hue', 'saturation', 'color', 'luminosity']);

export function psdBlend(b: PsdBlend | undefined, warn: Warn): BlendMode {
  if (!b || b === 'pass through') return 'normal';
  if (SAME.has(b)) return b.replace(' ', '-') as BlendMode;
  warn(`מצב מיזוג ${b} (הוחלף בקרוב ביותר)`);
  return NEAR[b] ?? 'normal';
}

/* ---------- פונט ---------- */

const WEIGHTS: Array<[RegExp, number]> = [
  [/hairline|thin/i, 100], [/(extra|ultra)[ -]?light/i, 200], [/(semi|demi)[ -]?bold/i, 600], [/(extra|ultra)[ -]?bold/i, 800],
  [/black|heavy/i, 900], [/light/i, 300], [/medium/i, 500], [/bold/i, 700],
];
export interface FontName { family: string; weight: number; italic: boolean }

/** שם PostScript (Assistant-ExtraBold, Arial-BoldMT, MyriadPro-Regular) → משפחה, משקל, נטוי */
export function parseFontName(ps: string): FontName {
  const i = ps.indexOf('-');
  const fam = (i < 0 ? ps : ps.slice(0, i)).replace(/(PS)?MT$/, '').replace(/PS$/, '');
  const suf = i < 0 ? '' : ps.slice(i + 1);
  return {
    family: fam.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').replace(/_/g, ' ').trim(),
    weight: WEIGHTS.find(([r]) => r.test(suf))?.[1] ?? 400,
    italic: /italic|oblique/i.test(suf),
  };
}
export const fontKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9֐-׿]/g, '');

/** מחליף ערך enum של 4 תווים בקובץ (סוג + אורך 0/4 + ערך) בערך תקין באותו אורך. מחזיר כמה הוחלפו */
export function neutralizeEnum(b: Uint8Array, type: string, value: string, to: string): number {
  const code = (s: string) => [...s].map((c) => c.charCodeAt(0));
  const T = code(type), V = code(value), N = code(to);
  let n = 0;
  for (let i = b.indexOf(T[0]); i >= 0 && i + 12 <= b.length; i = b.indexOf(T[0], i + 1)) {
    if (b[i + 1] !== T[1] || b[i + 2] !== T[2] || b[i + 3] !== T[3]) continue;
    if (b[i + 4] || b[i + 5] || b[i + 6] || (b[i + 7] !== 0 && b[i + 7] !== 4)) continue;
    if (V.some((v, k) => b[i + 8 + k] !== v)) continue;
    b.set(N, i + 8);
    n++;
  }
  return n;
}

/* ---------- נתיבים ---------- */

export const simplePaths = (m: LayerVectorMask) => !m.invert && !m.fillStartsWithAllPixels && m.paths.every((p) => !p.operation || p.operation === 'combine');

export function psdSubs(paths: BezierPath[]): SubPath[] {
  return paths.filter((p) => p.knots.length > 1).map((p) => ({
    closed: !p.open,
    pts: p.knots.map((k) => { const [ix, iy, x, y, ox, oy] = k.points; return { x, y, ix, iy, ox, oy, smooth: k.linked }; }),
  }));
}

/* ---------- מילוי ---------- */

type Grad = { type?: string; colorStops?: Array<{ color: Color; location: number; midpoint?: number }>; opacityStops?: Array<{ opacity: number; location?: number }> };

/** מעבר צבע → שני צבעי הקצה. null = לא ניתן לייצוג (רעש). exact=false = היו יותר משני צבעים או שקיפות */
export function gradEnds(g: Grad | undefined, reverse?: boolean): { a: string; b: string; exact: boolean } | null {
  if (!g || g.type === 'noise' || !g.colorStops?.length) return null;
  const st = [...g.colorStops].sort((x, y) => x.location - y.location);
  let a = psdColor(st[0].color), b = psdColor(st[st.length - 1].color);
  if (reverse) [a, b] = [b, a];
  const exact = st.length <= 2 && st[0].location <= 0.01 && st[st.length - 1].location >= 0.99 && (g.opacityStops ?? []).every((o) => o.opacity >= 0.995);
  return { a, b, exact };
}

/** כל הצבעים והשקיפויות של מעבר צבע, לפי סדר. נקודת אמצע שהוזזה (midpoint) הופכת לצבע ביניים */
export function gradStops(g: Grad, reverse?: boolean): GradStop[] {
  const cs = [...g.colorStops!].sort((x, y) => x.location - y.location).map((c) => ({ at: c.location, rgb: hexRgb(psdColor(c.color)), mid: c.midpoint ?? 0.5 }));
  const os = [...(g.opacityStops ?? [])].map((o) => ({ at: o.location ?? 0, a: o.opacity })).sort((x, y) => x.at - y.at);
  const alpha = (at: number) => {
    const j = os.findIndex((o) => o.at >= at);
    if (!os.length) return 1;
    if (j < 0) return os[os.length - 1].a;
    if (j === 0 || os[j].at === os[j - 1].at) return os[j].a;
    return os[j - 1].a + (os[j].a - os[j - 1].a) * ((at - os[j - 1].at) / (os[j].at - os[j - 1].at));
  };
  const all: Array<{ at: number; rgb: number[] }> = [];
  cs.forEach((c, i) => {
    const p = cs[i - 1];
    // ה-midpoint שייך לצבע השני בכל זוג
    if (p && c.at > p.at && Math.abs(c.mid - 0.5) > 0.02) all.push({ at: p.at + (c.at - p.at) * c.mid, rgb: p.rgb.map((v, k) => (v + c.rgb[k]) / 2) });
    all.push(c);
  });
  const color = (at: number) => {
    const j = all.findIndex((c) => c.at > at);
    if (j < 0) return all[all.length - 1].rgb;
    if (j === 0) return all[0].rgb;
    const p = all[j - 1], t = (at - p.at) / (all[j].at - p.at);
    return p.rgb.map((v, k) => v + (all[j].rgb[k] - v) * t);
  };
  const extra = os.filter((o) => !all.some((c) => Math.abs(c.at - o.at) < 0.001)).map((o) => ({ at: o.at, rgb: color(o.at) }));
  const out = [...all, ...extra].map((c, i) => ({ c, i })).sort((x, y) => x.c.at - y.c.at || x.i - y.i)
    .map(({ c }): GradStop => [+c.at.toFixed(4), rgbToHex(c.rgb[0], c.rgb[1], c.rgb[2]), +alpha(c.at).toFixed(3)]);
  return reverse ? out.reverse().map(([at, c, a]): GradStop => [+(1 - at).toFixed(4), c, a]) : out;
}
const hexRgb = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

/** null = מילוי שאי אפשר לערוך אצלנו (דוגמה, מעבר מורכב) */
export function psdFill(v: VectorContent | undefined): Fill | null {
  if (!v) return null;
  if (v.type === 'color') return { type: 'solid', color: psdColor(v.color), color2: '#ffffff', angle: 90 };
  if (v.type === 'solid') {
    const e = gradEnds(v, v.reverse);
    const style = v.style ?? 'linear';
    if (!e?.exact || (style !== 'linear' && style !== 'radial') || (v.scale ?? 1) !== 1) return null;
    return { type: style, color: e.a, color2: e.b, angle: v.angle ?? 90 };
  }
  return null;
}

/* ---------- אפקטים ---------- */

const px = (v: { value: number } | undefined, d = 0) => v?.value ?? d;

export function psdEffects(e: LayerEffectsInfo | undefined, globalAngle: number, warn: Warn): Effects {
  const fx = defaultEffects();
  if (!e || e.disabled) return fx;
  const on = <T extends { enabled?: boolean; present?: boolean }>(a: T[] | undefined, name: string): T | null => {
    const l = (a ?? []).filter((x) => x.enabled);
    if (l.length > 1) warn(`כמה ${name} באותה שכבה (נשאר אחד)`);
    return l[0] ?? null;
  };
  const one = <T extends { enabled?: boolean }>(x: T | undefined) => (x?.enabled ? x : null);
  const angle = (x: { useGlobalLight?: boolean; angle?: number }) => (x.useGlobalLight ? globalAngle : x.angle ?? 120);
  const mode = (b: string | undefined, usual: string[], name: string) => { if (b && b !== 'normal' && !usual.includes(b)) warn(`מצב מיזוג בתוך ${name}`); };

  const ds = on(e.dropShadow, 'Drop Shadow');
  if (ds) { fx.shadow = { on: true, color: psdColor(ds.color), opacity: ds.opacity ?? 0.75, angle: angle(ds), distance: px(ds.distance), blur: px(ds.size), ...(px(ds.choke) > 0 ? { spread: Math.min(1, px(ds.choke) / 100) } : {}) }; mode(ds.blendMode, ['multiply'], 'Drop Shadow'); }
  const is = on(e.innerShadow, 'Inner Shadow');
  if (is) { fx.innerShadow = { on: true, color: psdColor(is.color), opacity: is.opacity ?? 0.75, angle: angle(is), distance: px(is.distance), blur: px(is.size) }; mode(is.blendMode, ['multiply'], 'Inner Shadow'); }
  const og = one(e.outerGlow);
  if (og) { fx.glow = { on: true, color: psdColor(og.color, '#ffffbe'), opacity: og.opacity ?? 0.75, size: px(og.size) }; mode(og.blendMode, ['screen'], 'Outer Glow'); }
  const ig = one(e.innerGlow);
  if (ig) { fx.innerGlow = { on: true, color: psdColor(ig.color, '#ffffbe'), opacity: ig.opacity ?? 0.75, size: px(ig.size) }; mode(ig.blendMode, ['screen'], 'Inner Glow'); if (ig.source === 'center') warn('Inner Glow מהמרכז'); }
  const ov = on(e.solidFill, 'Color Overlay');
  if (ov) { fx.overlay = { on: true, color: psdColor(ov.color), opacity: ov.opacity ?? 1 }; mode(ov.blendMode, [], 'Color Overlay'); }
  const gr = on(e.gradientOverlay, 'Gradient Overlay');
  if (gr) {
    const g = gradEnds(gr.gradient, gr.reverse);
    if (g) {
      const style = gr.type === 'radial' ? 'radial' : 'linear';
      const stops = g.exact ? null : gradStops(gr.gradient as Grad, gr.reverse), scale = gr.scale ?? 1;
      fx.gradient = { on: true, color: g.a, color2: g.b, opacity: gr.opacity ?? 1, angle: gr.angle ?? 90, style, ...(stops ? { stops } : {}), ...(scale !== 1 ? { scale } : {}) };
      if ((gr.type && gr.type !== style) || gr.align === false || gr.offset?.x || gr.offset?.y) warn('Gradient Overlay בסגנון או במיקום מיוחד');
      mode(gr.blendMode, [], 'Gradient Overlay');
    } else warn('Gradient Overlay');
  }
  const st = on(e.stroke, 'Stroke');
  if (st) {
    const g = st.fillType === 'gradient' ? gradEnds(st.gradient, false) : null;
    const w = px(st.size, 1);
    fx.stroke = { on: true, color: g ? g.a : psdColor(st.color), width: w, opacity: st.opacity ?? 1, ...(st.position === 'inside' || st.position === 'center' ? { pos: st.position } : {}) };
    if (st.fillType && st.fillType !== 'color') warn('Stroke במעבר צבע או בדוגמה');
  }
  if (one(e.bevel)) warn('Bevel & Emboss');
  if (one(e.satin)) warn('Satin');
  if (one(e.patternOverlay)) warn('Pattern Overlay');
  return fx;
}

/* ---------- התאמות ---------- */

type Pts = number[][];
const line = (): Pts => [[0, 0], [255, 255]];

/** null = אין אצלנו התאמה מקבילה */
export function psdAdjust(a: AdjustmentLayer, warn: Warn): { kind: AdjustKind; p: Record<string, unknown> } | null {
  switch (a.type) {
    case 'brightness/contrast': return { kind: 'brightness', p: { brightness: a.brightness ?? 0, contrast: a.contrast ?? 0 } };
    case 'levels': {
      // ag-psd מחזיר את הערוצים כמערך (0 = משולב)
      const c = ((a as unknown as { channels?: Lv[] }).channels ?? [])[0] ?? (a as unknown as { rgb?: Lv }).rgb;
      if (!c) return null;
      const rest = ((a as unknown as { channels?: Lv[] }).channels ?? []).slice(1, 4);
      if (rest.some((x) => x && (x.shadowInput || x.highlightInput !== 255 || x.shadowOutput || x.highlightOutput !== 255 || Math.abs((x.midtoneInput || 1) - 1) > 0.01))) warn('Levels לפי ערוץ');
      return { kind: 'levels', p: { inBlack: c.shadowInput, inWhite: c.highlightInput, gamma: c.midtoneInput || 1, outBlack: c.shadowOutput, outWhite: c.highlightOutput } };
    }
    case 'curves': {
      const ch = a.channels ?? [];
      if (!ch.length) return null;
      const at = (i: number): Pts => (ch[i]?.length > 1 ? ch[i].map((n) => [n.input, n.output]) : line());
      return { kind: 'curves', p: { channel: 'rgb', rgb: at(0), r: at(1), g: at(2), b: at(3) } };
    }
    case 'exposure': return { kind: 'exposure', p: { exposure: a.exposure ?? 0, offset: a.offset ?? 0, gamma: a.gamma ?? 1 } };
    case 'vibrance': return { kind: 'vibrance', p: { vibrance: a.vibrance ?? 0, saturation: a.saturation ?? 0 } };
    case 'hue/saturation': {
      if (a.colorize && a.colorization) return { kind: 'hueSat', p: { ...a.colorization, hue: ((a.colorization.hue % 360) + 360) % 360, colorize: true } };
      if ([a.reds, a.yellows, a.greens, a.cyans, a.blues, a.magentas].some((c) => c && (c.hue || c.saturation || c.lightness))) warn('Hue/Saturation לפי צבע');
      return { kind: 'hueSat', p: { hue: a.master?.hue ?? 0, saturation: a.master?.saturation ?? 0, lightness: a.master?.lightness ?? 0, colorize: false } };
    }
    case 'color balance': {
      const t = (v?: { cyanRed: number; magentaGreen: number; yellowBlue: number }) => (v ? [v.cyanRed, v.magentaGreen, v.yellowBlue] : [0, 0, 0]);
      return { kind: 'colorBalance', p: { tone: 'midtones', shadows: t(a.shadows), midtones: t(a.midtones), highlights: t(a.highlights), preserve: a.preserveLuminosity ?? true } };
    }
    case 'black & white': return { kind: 'bw', p: { reds: a.reds ?? 40, yellows: a.yellows ?? 60, greens: a.greens ?? 40, cyans: a.cyans ?? 60, blues: a.blues ?? 20, magentas: a.magentas ?? 80, tint: !!a.useTint, tintColor: psdColor(a.tintColor, '#e1c39b') } };
    case 'invert': return { kind: 'invert', p: {} };
    case 'posterize': return { kind: 'posterize', p: { levels: a.levels ?? 4 } };
    case 'threshold': return { kind: 'threshold', p: { level: a.level ?? 128 } };
    case 'gradient map': {
      const e = a.gradientType === 'noise' ? null : gradEnds({ type: 'solid', colorStops: a.colorStops }, a.reverse);
      if (!e) return null;
      if ((a.colorStops?.length ?? 0) > 2) warn('Gradient Map עם יותר משני צבעים');
      return { kind: 'gradientMap', p: { c1: e.a, c2: e.b } };
    }
    default: return null;
  }
}
interface Lv { shadowInput: number; highlightInput: number; shadowOutput: number; highlightOutput: number; midtoneInput: number }

/** הקו הפנימי של צורה בפוטושופ: הנתיב מצטמצם בחצי עובי, כך שקו ממורכז נופל בדיוק בתוך הצורה */
export function insetSubs(subs: SubPath[], b: { x: number; y: number; w: number; h: number }, d: number): SubPath[] {
  const kx = (b.w - 2 * d) / b.w, ky = (b.h - 2 * d) / b.h;
  if (!(kx > 0) || !(ky > 0)) return subs;
  const cx = b.x + b.w / 2, cy = b.y + b.h / 2, X = (v: number) => cx + (v - cx) * kx, Y = (v: number) => cy + (v - cy) * ky;
  return subs.map((s) => ({ ...s, pts: s.pts.map((p) => ({ ...p, x: X(p.x), y: Y(p.y), ix: X(p.ix), iy: Y(p.iy), ox: X(p.ox), oy: Y(p.oy) })) }));
}
