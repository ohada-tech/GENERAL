/**
 * Create Outlines (מצב וקטור): טקסט → צורה וקטורית. הטקסט מצויר ברזולוציה גבוהה בדיוק כמו בעורך
 * (אותו פונט, bidi, Tracking, עיצוב חלקי, טקסט אנכי), וקווי המתאר נעקבים ומותאמים לבזייה.
 * בגובה em של כ-600 פיקסלים, הסטייה מהגליף המקורי קטנה מאלפית ה-em.
 * עיצוב חלקי בכמה צבעים → צורה לכל צבע.
 */
import type { TextLayer } from './model';
import { ctx2d, newCanvas } from './model';
import type { Mat, SubPath } from './paths';
import { fitClosedLoop, mapSubs, traceMask } from './paths';
import { drawText, layoutText } from './text';
import { layerMatrix } from './render';

export interface OutlinePart { color: string; subs: SubPath[] }

const MAX_PX = 36e6;

const hexRgb = (c: string): [number, number, number] => {
  const m = /^#?([0-9a-f]{6})$/i.exec(c.trim()) ?? /^#?([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(c.trim());
  if (!m) return [0, 0, 0];
  if (m.length === 4) return [parseInt(m[1] + m[1], 16), parseInt(m[2] + m[2], 16), parseInt(m[3] + m[3], 16)];
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};

/** כל הצבעים שבשימוש בשכבה (הסגנון וקטעי העיצוב החלקי), בלי כפולים */
export function textColors(l: Pick<TextLayer, 'style' | 'runs'>): string[] {
  const all = [l.style.color, ...(l.runs ?? []).map((r) => r.color).filter((c): c is string => !!c)].map((c) => c.toLowerCase());
  return [...new Set(all)];
}

/**
 * פיקסלים אטומים (אלפא >= 128) → מסכה לכל צבע, לפי הצבע הקרוב ביותר. שוליים מוחלקים בין שני צבעים הולכים לקרוב.
 * מיוצא לבדיקות.
 */
export function splitByColor(data: ArrayLike<number>, n: number, colors: string[]): Uint8Array[] {
  const rgb = colors.map(hexRgb);
  const masks = colors.map(() => new Uint8Array(n));
  for (let i = 0; i < n; i++) {
    const a = data[i * 4 + 3];
    if (a < 128) continue;
    let best = 0;
    if (rgb.length > 1) {
      // הצבע מגיע מוכפל באלפא? לא — getImageData מחזיר ערכים לא מוכפלים
      let bd = Infinity;
      for (let k = 0; k < rgb.length; k++) {
        const dr = data[i * 4] - rgb[k][0], dg = data[i * 4 + 1] - rgb[k][1], db = data[i * 4 + 2] - rgb[k][2];
        const d = dr * dr + dg * dg + db * db;
        if (d < bd) { bd = d; best = k; }
      }
    }
    masks[best][i] = 255;
  }
  return masks;
}

// סבולת מתחת לגובה מדרגת הפיקסל (0.71) גורמת להתאמה לרדוף אחרי המדרגות ולהתפוצץ (סטייה של עשרות פיקסלים, ידיות פרועות).
// ב-1.2: סטייה מתחת לפיקסל בגובה em של 600 (נמדד על טבעת סינתטית), ומעט נקודות עיגון
export const OUTLINE_TOL = 1.2;

/** מסכה (0/255) → תתי-נתיבים בזייה בפיקסלים של המסכה */
export function maskToSubs(mask: ArrayLike<number>, W: number, H: number): SubPath[] {
  return traceMask(mask, W, H, 128).map((loop) => fitClosedLoop(loop, OUTLINE_TOL)).filter((s): s is SubPath => !!s);
}

/** קווי המתאר של שכבת טקסט במרחב המסמך */
export function textOutlines(l: TextLayer): OutlinePart[] {
  const L = layoutText(l);
  const size = Math.max(1, l.style.size);
  // שוליים לגליפים שגולשים מהתיבה (נטוי, תחתונים, שורה ארוכה מרוחב הפסקה — לשני הצדדים, כי ביישור לימין היא גולשת שמאלה)
  const pad = Math.ceil(size * 0.6 + Math.max(0, (L.ink ?? 0) - L.w));
  const w0 = L.w + pad * 2, h0 = L.h + pad * 2;
  let k = 600 / size;
  if (w0 * k * h0 * k > MAX_PX) k = Math.sqrt(MAX_PX / (w0 * h0));
  k = Math.max(0.25, k);
  const W = Math.ceil(w0 * k), H = Math.ceil(h0 * k);
  const c = newCanvas(W, H);
  const x = ctx2d(c, true);
  x.setTransform(k, 0, 0, k, pad * k, pad * k);
  drawText(x, l);
  const img = x.getImageData(0, 0, W, H).data;
  // ראש הקנבס (פיקסלים) → מקומי → מסמך
  const m = layerMatrix(l);
  const toDoc: Mat = { a: m.a / k, b: m.b / k, c: m.c / k, d: m.d / k, e: m.e - m.a * pad - m.c * pad, f: m.f - m.b * pad - m.d * pad };
  const colors = textColors(l);
  const masks = splitByColor(img, W * H, colors);
  const parts: OutlinePart[] = [];
  masks.forEach((mask, i) => {
    const subs = maskToSubs(mask, W, H);
    if (subs.length) parts.push({ color: colors[i], subs: mapSubs(subs, toDoc) });
  });
  c.width = c.height = 1;
  return parts;
}
