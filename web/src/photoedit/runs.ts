/** עיצוב חלקי בתוך שכבת טקסט (מילה בצבע אחר, משקל אחר…): פעולות טהורות על TextLayer.runs */
import type { RunStyle, TextLayer, TextRun, TextStyle } from './model';

export const RUN_KEYS = ['color', 'weight', 'italic', 'underline', 'family'] as const;
type WithRuns = Pick<TextLayer, 'style' | 'runs'>;
type Full = Pick<TextLayer, 'text' | 'style' | 'runs'>;

const runAt = (runs: TextRun[] | undefined, i: number) => runs?.find((r) => r.s <= i && i < r.e);

/** חתימה של מראה הטקסט: לזהות שינוי סגנון שנעשה תוך כדי עריכה */
export const textLook = (l: Pick<TextLayer, 'style' | 'runs' | 'boxW'>) => JSON.stringify([l.style, l.runs ?? [], l.boxW]);

/** הסגנון בפועל של התו i */
export function styleAt(l: WithRuns, i: number): TextStyle {
  const r = runAt(l.runs, i);
  return r ? { ...l.style, ...pick(r) } : l.style;
}

/** הטווח a..b מחולק לקטעים בעלי סגנון אחיד */
export function splitRuns(l: WithRuns, a: number, b: number): Array<[number, number]> {
  const cuts = new Set<number>([a, b]);
  for (const r of l.runs ?? []) { if (r.s > a && r.s < b) cuts.add(r.s); if (r.e > a && r.e < b) cuts.add(r.e); }
  const p = [...cuts].sort((x, y) => x - y);
  return p.slice(1).map((e, i) => [p[i], e]);
}

function pick(r: RunStyle): RunStyle {
  const o: Record<string, unknown> = {};
  for (const k of RUN_KEYS) if (r[k] !== undefined) o[k] = r[k];
  return o as RunStyle;
}

function normalize(runs: TextRun[], base?: TextStyle): TextRun[] {
  const out: TextRun[] = [];
  for (const r of [...runs].sort((x, y) => x.s - y.s)) {
    if (r.e <= r.s) continue;
    const st = pick(r) as Record<string, unknown>;
    if (base) for (const k of RUN_KEYS) if (st[k] === base[k]) delete st[k];
    if (!Object.keys(st).length) continue;
    const last = out[out.length - 1];
    if (last && last.e === r.s && JSON.stringify(pick(last)) === JSON.stringify(pick(st as RunStyle))) last.e = r.e;
    else out.push({ s: r.s, e: r.e, ...st } as TextRun);
  }
  return out;
}

/** מחיל סגנון על התווים a..b; ערך ששווה לסגנון השכבה נמחק מהקטע */
export function setRunStyle(l: Full, a: number, b: number, patch: Partial<TextStyle>): TextRun[] {
  const p = pick(patch as RunStyle), n = l.text.length;
  const cuts = [...new Set([0, n, a, b, ...(l.runs ?? []).flatMap((r) => [r.s, r.e])])].filter((x) => x >= 0 && x <= n).sort((x, y) => x - y);
  const out: TextRun[] = [];
  for (let i = 0; i + 1 < cuts.length; i++) {
    const s = cuts[i], e = cuts[i + 1], r = runAt(l.runs, s);
    out.push({ ...(r ? pick(r) : {}), ...(s >= a && e <= b ? p : {}), s, e });
  }
  return normalize(out, l.style);
}

/** הטקסט השתנה בעריכה: הקטעים זזים עם התווים שלהם; מה שהוקלד בתוך קטע (או מיד אחריו) יורש אותו */
export function shiftRuns(runs: TextRun[], before: string, after: string): TextRun[] {
  let p = 0;
  while (p < before.length && p < after.length && before[p] === after[p]) p++;
  let q = 0;
  while (q < before.length - p && q < after.length - p && before[before.length - 1 - q] === after[after.length - 1 - q]) q++;
  const oldEnd = before.length - q, newEnd = after.length - q;
  const at = (i: number) => (i >= oldEnd ? i + newEnd - oldEnd : Math.min(i, p));
  // קטע שמתחיל באמצע מה שהוחלף לא צובע את מה שהוקלד במקומו (כמו בפוטושופ: הטקסט החדש יורש מתחילת הבחירה)
  const start = (i: number) => (i > p && i < oldEnd ? newEnd : at(i));
  return normalize(runs.map((r) => ({ ...r, s: start(r.s), e: r.s <= p && r.e > p && r.e < oldEnd ? newEnd : at(r.e) })));
}

/** קובץ שמור: קטע פגום או מחוץ לטקסט נזרק */
export function sanitizeRuns(v: unknown, len: number): TextRun[] {
  if (!Array.isArray(v)) return [];
  const ok = { color: 'string', weight: 'number', italic: 'boolean', underline: 'boolean', family: 'string' } as const;
  let at = 0;
  const out: TextRun[] = [];
  for (const r of v as Array<Record<string, unknown> | null>) {
    if (!r || !Number.isInteger(r.s) || !Number.isInteger(r.e)) continue;
    const s = Math.max(at, r.s as number), e = Math.min(len, r.e as number);
    if (e <= s) continue;
    const st: Record<string, unknown> = {};
    for (const k of RUN_KEYS) if (typeof r[k] === ok[k]) st[k] = r[k];
    out.push({ s, e, ...st } as TextRun);
    at = e;
  }
  return normalize(out);
}

const RTL = /[֐-ࣿיִ-﷽ﹰ-ﻼ]/;
const LTR = /[A-Za-z0-9À-ɏ%₪$€]/;
export interface Seg { a: number; b: number; dir: 'rtl' | 'ltr' }

/** קטעי שורה בסדר ציור משמאל לימין. קטע נחתך גם במעבר עברית/אנגלית, ורצף בכיוון ההפוך לבסיס נשאר בסדר הקריאה שלו */
export function visualOrder(line: string, segs: Array<[number, number]>, base: 'rtl' | 'ltr'): Seg[] {
  const n = line.length;
  const dirs = Array.from({ length: n }, (_, i): 'rtl' | 'ltr' | null => (RTL.test(line[i]) ? 'rtl' : LTR.test(line[i]) ? 'ltr' : null));
  // תו ניטרלי: בין שני צדדים זהים שייך אליהם, אחרת לכיוון הבסיס
  const lv = dirs.map((d, i) => {
    if (d) return d;
    let a = i, b = i;
    while (a >= 0 && !dirs[a]) a--;
    while (b < n && !dirs[b]) b++;
    const l = a >= 0 ? dirs[a]! : base, r = b < n ? dirs[b]! : base;
    return l === r ? l : base;
  });
  const parts: Seg[] = [];
  for (const [s, e] of segs) {
    let a = s;
    for (let i = s + 1; i <= e; i++) if (i === e || lv[i] !== lv[a]) { parts.push({ a, b: i, dir: lv[a] ?? base }); a = i; }
  }
  const groups: Seg[][] = [];
  for (const p of parts) { const g = groups[groups.length - 1]; if (g && g[0].dir === p.dir) g.push(p); else groups.push([p]); }
  const vis = groups.map((g) => (g[0].dir === 'rtl' ? [...g].reverse() : g));
  return (base === 'rtl' ? vis.reverse() : vis).flat();
}
