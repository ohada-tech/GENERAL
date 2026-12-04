/**
 * Text Engine — פריסה ורינדור של שכבות טקסט. עברית ואנגלית: הקנבס מקבל direction=rtl/ltr ומטפל ב-bidi בעצמו,
 * כך שאותיות לא מתהפכות וסימני פיסוק נשארים במקום. גלישה לפי מילים בתיבת פסקה.
 */
import type { TextLayer, TextStyle } from './model';
import { splitRuns, styleAt, visualOrder } from './runs';

export interface TextLayout {
  lines: string[];
  /** היסט של תחילת כל שורה בטקסט המקורי (לעיצוב חלקי) */
  starts?: number[];
  w: number;
  h: number;
  /** רוחב השורה הארוכה ביותר, כשהיא ארוכה מתיבת הפסקה (מילה אחת שלא נכנסת) */
  ink?: number;
  lineH: number;
  ascent: number;
  descent: number;
  font: string;
  spacing: number;
  /** טקסט אנכי: lines = עמודות (מימין לשמאל), adv = הגובה של כל תו בעמודה, lineH = רוחב עמודה */
  vertical?: boolean;
  adv?: number;
}

const FALLBACK = '"Assistant", "Heebo", "Arial Hebrew", Arial, sans-serif';
export const fontString = (s: TextStyle, size = s.size) => `${s.italic ? 'italic ' : ''}${s.weight} ${size}px "${s.family}", ${FALLBACK}`;

let mctx: CanvasRenderingContext2D | null = null;
const measureCtx = () => (mctx ??= document.createElement('canvas').getContext('2d')!);

const cache = new Map<string, TextLayout>();
let epoch = 0;
/** עולה בכל פעם שהפונטים הזמינים השתנו: תמונה שמורה של טקסט מלפני כן כבר לא נכונה */
export const textEpoch = () => epoch;
/** פונט נטען או נוסף: מדידות ותמונות שמורות של טקסט מחושבות מחדש */
export const clearTextCache = () => { epoch++; cache.clear(); };
export const dropLayouts = () => cache.clear();

/** קובצי הפונט מחולקים לפי שפה: בלי אות עברית בדוגמה נטען רק החלק הלטיני, והעברית מצוירת בפונט חלופי */
const FONT_SAMPLE = 'אשA1';

/** פונט מותקן במחשב שהדפדפן מכיר רק בשם ה-PostScript שלו (NarkisBlockMF-Condensed): נרשם כמשפחה בשם הזה */
const localTried = new Map<string, Promise<boolean>>();
export function localFace(ps: string): Promise<boolean> {
  let p = localTried.get(ps);
  if (!p) {
    p = (async () => {
      try {
        const f = new FontFace(ps, `local("${ps}")`);
        await f.load();
        document.fonts.add(f);
        return true;
      } catch { return false; }
    })();
    localTried.set(ps, p);
  }
  return p;
}
/** שם משפחה בצורת PostScript: ככה נשמרים במסמך פונטים שנרשמו ב-localFace */
export const isPsName = (family: string) => /^[A-Za-z0-9_]+-[A-Za-z0-9]+$/.test(family);

const pending = new Set<string>();
/** מבקש טעינת פונט; מחזיר true אם הוא כבר זמין. כשייטען — onLoad יקרא כדי לרנדר מחדש */
export function ensureFont(s: TextStyle, onLoad: () => void): boolean {
  const f = `${s.italic ? 'italic ' : ''}${s.weight} 40px "${s.family}"`;
  if (isPsName(s.family) && !localTried.has(s.family)) {
    void localFace(s.family).then((ok) => { if (ok) { clearTextCache(); onLoad(); } });
    return false;
  }
  try {
    if (document.fonts.check(f, FONT_SAMPLE)) return true;
  } catch {
    return true;
  }
  if (!pending.has(f)) {
    pending.add(f);
    document.fonts.load(f, FONT_SAMPLE).then(() => { pending.delete(f); clearTextCache(); onLoad(); }, () => pending.delete(f));
  }
  return false;
}

function prep(ctx: CanvasRenderingContext2D, s: TextStyle) {
  ctx.font = fontString(s);
  ctx.direction = s.dir;
  ctx.fontKerning = s.kerning ? 'normal' : 'none';
  const spacing = (s.tracking / 1000) * s.size;
  (ctx as CanvasRenderingContext2D & { letterSpacing?: string }).letterSpacing = `${spacing}px`;
  return spacing;
}

const shown = (l: { text: string; style: TextStyle }) => (l.style.caps ? l.text.toUpperCase() : l.text);

export const isVertical = (l: Pick<TextLayer, 'orientation'>) => l.orientation === 'v';

/** תווים לעמודה אנכית (גרפמות בסיסיות — אותיות עם ניקוד נשארות יחד) */
export const verticalChars = (col: string) => col.match(/\P{M}\p{M}*/gu) ?? [];

function layoutVertical(l: Pick<TextLayer, 'text' | 'style' | 'boxW'>, ctx: CanvasRenderingContext2D, spacing: number): TextLayout {
  const cols = shown(l).split('\n');
  const m = ctx.measureText('אAgy');
  const ascent = m.fontBoundingBoxAscent ?? l.style.size * 0.9;
  const descent = m.fontBoundingBoxDescent ?? l.style.size * 0.25;
  const lineH = l.style.leading > 0 ? l.style.leading : l.style.size * 1.2;
  const adv = Math.max(1, l.style.size * 1.05 + spacing);
  const maxN = Math.max(1, ...cols.map((c) => verticalChars(c).length));
  return { lines: cols, w: Math.max(1, Math.ceil(cols.length * lineH)), h: Math.max(1, Math.ceil(maxN * adv)), lineH, ascent, descent, font: ctx.font, spacing, vertical: true, adv };
}

export function layoutText(l: Pick<TextLayer, 'text' | 'style' | 'boxW' | 'runs'> & { orientation?: 'h' | 'v' }): TextLayout {
  const key = JSON.stringify([l.text, l.style, l.boxW, l.orientation ?? 'h', l.runs ?? 0]);
  const hit = cache.get(key);
  if (hit) return hit;
  const ctx = measureCtx();
  const spacing = prep(ctx, l.style);
  if (isVertical(l)) {
    const out = layoutVertical(l, ctx, spacing);
    if (cache.size > 400) cache.clear();
    cache.set(key, out);
    return out;
  }
  const width = (t: string, at: number) => {
    if (!l.runs?.length) return ctx.measureText(t).width;
    let sum = 0;
    for (const [a, b] of splitRuns(l, at, at + t.length)) { ctx.font = fontString(styleAt(l, a)); sum += ctx.measureText(t.slice(a - at, b - at)).width; }
    ctx.font = fontString(l.style);
    return sum;
  };
  const lines: string[] = [], starts: number[] = [];
  let off = 0;
  for (const para of shown(l).split('\n')) {
    let at = off;
    off += para.length + 1;
    if (l.boxW == null || !para) { lines.push(para); starts.push(at); continue; }
    const words = para.split(/(\s+)/);
    let cur = '';
    for (const w of words) {
      const next = cur + w;
      if (cur && width(next.trimEnd(), at) > l.boxW) {
        lines.push(cur.trimEnd());
        starts.push(at);
        at += next.length - w.trimStart().length;
        cur = w.trimStart();
      } else cur = next;
    }
    lines.push(cur.trimEnd());
    starts.push(at);
  }
  const m = ctx.measureText('אAgy');
  const ascent = m.fontBoundingBoxAscent ?? l.style.size * 0.9;
  const descent = m.fontBoundingBoxDescent ?? l.style.size * 0.25;
  const lineH = l.style.leading > 0 ? l.style.leading : l.style.size * 1.2;
  const longest = Math.max(1, ...lines.map((t, i) => width(t, starts[i])));
  const w = l.boxW ?? longest;
  const out: TextLayout = { lines, starts, w: Math.max(1, Math.ceil(w)), h: Math.max(1, Math.ceil(lines.length * lineH)), ...(longest > w ? { ink: Math.ceil(longest) } : {}), lineH, ascent, descent, font: ctx.font, spacing };
  if (cache.size > 400) cache.clear();
  cache.set(key, out);
  return out;
}

/** מצייר את הטקסט במרחב המקומי של השכבה (0,0 = פינה שמאלית עליונה של התיבה) */
export function drawText(ctx: CanvasRenderingContext2D, l: TextLayer, color = l.style.color, strokeOnly?: { width: number; color: string }) {
  const L = layoutText(l);
  const s = l.style;
  ctx.save();
  prep(ctx, s);
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = color;
  if (strokeOnly) {
    ctx.strokeStyle = strokeOnly.color;
    ctx.lineWidth = strokeOnly.width * 2;
    ctx.lineJoin = 'round';
    ctx.miterLimit = 2;
  }
  if (L.vertical) {
    // אנכי: עמודה ראשונה מימין, כל תו ממורכז בעמודה ומתחת לקודם
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.direction = 'ltr';
    (ctx as CanvasRenderingContext2D & { letterSpacing?: string }).letterSpacing = '0px';
    const adv = L.adv ?? s.size;
    L.lines.forEach((col, i) => {
      const cx = L.w - (i + 0.5) * L.lineH;
      verticalChars(col).forEach((ch, k) => {
        const cy = (k + 0.5) * adv;
        if (strokeOnly) ctx.strokeText(ch, cx, cy);
        else ctx.fillText(ch, cx, cy);
      });
      if (s.underline && !strokeOnly && col) ctx.fillRect(cx + L.lineH * 0.42, 0, Math.max(1, s.size * 0.05), verticalChars(col).length * adv);
    });
    ctx.restore();
    return;
  }
  L.lines.forEach((line, i) => {
    const top = i * L.lineH;
    const baseline = top + (L.lineH - (L.ascent + L.descent)) / 2 + L.ascent;
    const last = i === L.lines.length - 1;
    if (l.runs?.length) {
      // עיצוב חלקי: כל קטע מצויר בנפרד, בסדר החזותי שלו (bidi)
      const st0 = L.starts?.[i] ?? 0;
      const segs = visualOrder(line, splitRuns(l, st0, st0 + line.length).map(([a, b]) => [a - st0, b - st0]), s.dir).map((g) => {
        const r = styleAt(l, st0 + g.a);
        ctx.font = fontString(r);
        const t = line.slice(g.a, g.b);
        return { t, r, dir: g.dir, w: ctx.measureText(t).width };
      });
      const total = segs.reduce((n, g) => n + g.w, 0);
      const al = s.align === 'justify' ? (s.dir === 'rtl' ? 'right' : 'left') : s.align;
      let px = al === 'right' ? L.w - total : al === 'center' ? (L.w - total) / 2 : 0;
      ctx.textAlign = 'left';
      for (const g of segs) {
        ctx.font = fontString(g.r);
        ctx.direction = g.dir;
        if (strokeOnly) ctx.strokeText(g.t, px, baseline);
        else {
          ctx.fillStyle = g.r.color;
          ctx.fillText(g.t, px, baseline);
          if (g.r.underline) ctx.fillRect(px, baseline + s.size * 0.08, g.w, Math.max(1, s.size * 0.05));
        }
        px += g.w;
      }
      return;
    }
    if (s.align === 'justify' && l.boxW != null && !last && /\s/.test(line.trim())) {
      // יישור לשני הצדדים: פיזור הרווחים, מימין לשמאל בעברית
      const words = line.trim().split(/\s+/);
      const ww = words.map((w) => ctx.measureText(w).width);
      const gap = (L.w - ww.reduce((a, b) => a + b, 0)) / (words.length - 1);
      ctx.textAlign = 'left';
      let x = s.dir === 'rtl' ? L.w : 0;
      words.forEach((w, k) => {
        const px = s.dir === 'rtl' ? x - ww[k] : x;
        if (strokeOnly) ctx.strokeText(w, px, baseline);
        else ctx.fillText(w, px, baseline);
        x = s.dir === 'rtl' ? px - gap : px + ww[k] + gap;
      });
    } else {
      const align = s.align === 'justify' ? (s.dir === 'rtl' ? 'right' : 'left') : s.align;
      ctx.textAlign = align;
      const x = align === 'right' ? L.w : align === 'center' ? L.w / 2 : 0;
      if (strokeOnly) ctx.strokeText(line, x, baseline);
      else ctx.fillText(line, x, baseline);
      if (s.underline && !strokeOnly) {
        const lw = ctx.measureText(line).width;
        const x0 = align === 'right' ? x - lw : align === 'center' ? x - lw / 2 : x;
        ctx.fillRect(x0, baseline + s.size * 0.08, lw, Math.max(1, s.size * 0.05));
      }
    }
  });
  ctx.restore();
}
