/**
 * איפה חותכים: הקריינות מונחת על הטיימליין, ותכנות דינמי בוחר את כל נקודות החיתוך יחד —
 * בשקט שלפני השורה, מינימום 2 שניות לשוט, בלי לחרוג מהחומר שיש, והשורה נשמעת על השוט שמראה אותה.
 * כשאי אפשר הכול, השוט הקודם נמשך לתוך השורה (L-cut) לפני שהוא מתקצר. טהור, בלי שרת.
 */
import { cutFrameBefore, type TimelineWord } from './edl-time.js';
import type { TimedWord } from './edl-align.js';

/* ---------- הקריינות על הטיימליין ---------- */

export interface VoiceBlock {
  /** לפני איזו מילה (אינדקס ב-words); words.length = אחרי כולן */
  before: number;
  shot: number;
  sec: number;
}
export interface VoiceLayout {
  startSec: number;
  pieces: Array<[number, number, number]>;
  words: TimelineWord[];
  /** קטעי דיאלוג שנשמעים מתוך השוט עצמו */
  blocks: Array<{ shot: number; start: number; end: number }>;
  /** סוף מה שנשמע */
  endSec: number;
}

/** שקט לפני ואחרי דיאלוג, ובין קטעי קריינות שלא היו סמוכים במקור */
const BLOCK_BEFORE = 0.18;
const BLOCK_AFTER = 0.15;
const JOIN_GAP = 0.3;
/** שקט בתחילת הקובץ שמעליו חותכים אותו */
const HEAD_SILENCE = 0.35;
/** המילה הראשונה נשמעת כאן */
const FIRST_WORD_AT = 0.12;

const r3 = (x: number) => Math.round(x * 1000) / 1000;

export interface LayoutOpts {
  /** כמה לדחות את תחילת הקריינות */
  delay?: number;
  /** מילים שלא נשמעות בקריינות (נאמרות בדיאלוג של השוט) */
  drop?: ReadonlySet<number>;
  /** שקט שנפתח לפני מילה */
  breaks?: ReadonlyMap<number, number>;
  blocks?: VoiceBlock[];
}

/** הקריינות רציפה כמו שהוקלטה, אלא אם צריך לפתוח מקום לדיאלוג או לשוט בלי קריינות — ורק בשקט */
export function layoutVoice(words: TimedWord[], durationSec: number | null, o: LayoutOpts = {}): VoiceLayout {
  const drop = o.drop ?? new Set<number>();
  const breaks = o.breaks ?? new Map<number, number>();
  const blocks = [...(o.blocks ?? [])].sort((a, b) => a.before - b.before || a.shot - b.shot);
  const kept = words.map((_, i) => i).filter((i) => !drop.has(i));
  const tl: TimelineWord[] = [];
  const outBlocks: VoiceLayout['blocks'] = [];
  const fileEnd = durationSec ?? (words.length ? words.at(-1)!.end + 0.4 : 0);

  type Run = { first: number; last: number; shift: number; from: number; to: number };
  const runs: Run[] = [];
  let cursor = 0; // סוף מה שנשמע עד עכשיו בטיימליין
  let bi = 0;
  const placeBlocks = (until: number) => {
    let placed = false;
    while (bi < blocks.length && blocks[bi]!.before <= until) {
      const b = blocks[bi++]!;
      const start = outBlocks.length || tl.length ? cursor + BLOCK_BEFORE : Math.max(0, o.delay ?? 0) + FIRST_WORD_AT;
      outBlocks.push({ shot: b.shot, start: r3(start), end: r3(start + b.sec) });
      cursor = start + b.sec;
      placed = true;
    }
    return placed;
  };

  kept.forEach((i, k) => {
    const w = words[i]!;
    const prev = k ? kept[k - 1]! : -1;
    const hadBlock = placeBlocks(i);
    const extra = breaks.get(i) ?? 0;
    const adjacent = prev >= 0 && prev === i - 1;
    const run = runs.at(-1);
    if (run && adjacent && !hadBlock && extra <= 0) {
      run.last = i;
    } else {
      const gap = adjacent ? Math.max(0, w.start - words[prev]!.end) : JOIN_GAP;
      let start: number;
      if (hadBlock) start = cursor + BLOCK_AFTER;
      else if (prev >= 0) start = cursor + gap + extra;
      else start = Math.max(0, o.delay ?? 0) + (w.start > HEAD_SILENCE ? FIRST_WORD_AT : Math.max(FIRST_WORD_AT, w.start));
      runs.push({ first: i, last: i, shift: start - w.start, from: 0, to: 0 });
    }
    const shift = runs.at(-1)!.shift;
    tl.push({ i, text: w.text, start: r3(w.start + shift), end: r3(w.end + shift) });
    cursor = Math.max(cursor, w.end + shift);
  });
  placeBlocks(words.length);

  // גבולות הקטעים במקור: תמיד באמצע השקט
  runs.forEach((run, k) => {
    const a = words[run.first]!;
    const b = words[run.last]!;
    const before = run.first > 0 ? Math.max(0, a.start - words[run.first - 1]!.end) : a.start;
    const after = run.last < words.length - 1 ? Math.max(0, words[run.last + 1]!.start - b.end) : Math.max(0, fileEnd - b.end);
    const lastOne = k === runs.length - 1 && run.last === words.length - 1;
    run.from = run.first === 0 && a.start <= HEAD_SILENCE ? 0 : Math.max(0, a.start - Math.min(0.12, before / 2));
    run.to = lastOne ? fileEnd : b.end + Math.min(0.16, after / 2);
  });
  const single = runs.length === 1 && runs[0]!.first === 0 && runs[0]!.last === words.length - 1 && runs[0]!.from === 0 && runs[0]!.shift >= 0;
  const pieces: VoiceLayout['pieces'] = [];
  if (!single)
    for (const run of runs) {
      // קטע לא מתחיל לפני תחילת הסרט: מה שלפני המילה נחתך בשקט
      const from = Math.max(run.from, -run.shift);
      pieces.push([r3(from), r3(Math.max(from + 0.01, run.to)), r3(from + run.shift)]);
    }
  return {
    startSec: single ? r3(runs[0]!.shift) : 0,
    pieces,
    words: tl,
    blocks: outBlocks,
    endSec: Math.max(0, ...tl.map((w) => w.end), ...outBlocks.map((b) => b.end)),
  };
}

/* ---------- פתרון החיתוכים ---------- */

export interface CutShot {
  /** איפה נשמעת השורה של השוט (שניות בטיימליין); null = בלי קריינות */
  span: [number, number] | null;
  /** כמה שוטים חולקים את השורה (1 = רק הוא) */
  shares: number;
  /** דיאלוג: השוט חייב להכיל את כל הקטע */
  must: boolean;
  /** כמה חומר יש, וכמה בלי לוותר על מעברים ועל הכניסה */
  maxSec: number;
  softMaxSec: number;
  /** אורך נוח, ומעל hardMax רק כשאין ברירה */
  lo: number;
  hi: number;
  hardMax: number;
  /** אורך רצוי (שוט שקט / מושן) */
  want: number | null;
  wantWeight: number;
}
export interface CutTarget {
  /** איפה היינו רוצים לחתוך לפני השוט (שניות); null = לא משנה */
  at: number | null;
  /** מחיר להקדמה / לאיחור (לשנייה) */
  early: number;
  late: number;
  /** פריים נעול */
  fixed?: number | null;
}
export interface CutProblem {
  fps: number;
  minSec: number;
  words: TimedWord[];
  shots: CutShot[];
  /** לפני כל שוט, מהשני ואילך (shots.length - 1) */
  targets: CutTarget[];
  /** איפה מותר לסיים את התמונה, ובאיזה מחיר */
  ends: Array<{ frame: number; cost: number }>;
  /** פריימים נוספים שמותר לחתוך בהם (עריכה קודמת) */
  extra?: number[];
  leadSec?: number;
}
export interface CutSolution {
  /** shots.length + 1 פריימים: תחילת כל שוט, ובסוף — סוף התמונה */
  frames: number[];
  cost: number;
  /** שוטים שלא עומדים במינימום / חורגים מהחומר / לא מכילים דיאלוג */
  violations: number[];
}

const LEADS_ON = /^(של|את|על|עם|אל|לא|כי|גם|או|אם|מה|זה|כל|רק|עד|בין|כדי|אבל|יש|אין|בלי|הכי|the|a|an|of|to|and|or|in|on|for|with)$/i;

/** כל הפריימים שמותר לחתוך בהם: בשקט שלפני כל מילה, ולאורך שקט ארוך */
export function cutPoints(words: TimedWord[], fps: number, until: number, lead = 0.1): Array<{ frame: number; cost: number }> {
  const out = new Map<number, number>();
  const add = (frame: number, cost: number) => {
    if (frame <= 0 || frame > until) return;
    const cur = out.get(frame);
    if (cur === undefined || cost < cur) out.set(frame, cost);
  };
  const list = [...words].sort((a, b) => a.start - b.start);
  const step = 3;
  if (!list.length) {
    for (let f = step; f <= until; f += step) add(f, 0);
    return [...out].map(([frame, cost]) => ({ frame, cost })).sort((a, b) => a.frame - b.frame);
  }
  const fill = (from: number, to: number) => {
    for (let f = Math.ceil(from * fps); f <= Math.floor(to * fps + 1e-6); f += step) add(f, 0);
  };
  fill(step / fps, list[0]!.start - lead);
  add(cutFrameBefore(0, list[0]!.start, fps, lead), 0);
  let prevEnd = list[0]!.end;
  let prevText = list[0]!.text;
  for (let i = 1; i < list.length; i++) {
    const w = list[i]!;
    const gap = w.start - prevEnd;
    if (gap > -0.02) {
      const tight = gap < 0.03 ? 0.7 : gap < 0.08 ? 0.35 : gap < 0.15 ? 0.12 : 0;
      const t = prevText.trim();
      const phrase = /[.!?…]["'׳״”]?$/.test(t) ? -0.2 : /[,;:–—-]$/.test(t) ? -0.08 : LEADS_ON.test(t) ? 0.35 : 0;
      add(cutFrameBefore(prevEnd, w.start, fps, lead), tight + phrase);
      if (gap >= 0.4) fill(prevEnd + 2 / fps, w.start - lead);
    }
    if (w.end >= prevEnd) {
      prevEnd = w.end;
      prevText = w.text;
    }
  }
  fill(prevEnd + 1 / fps, until / fps);
  add(Math.ceil((prevEnd + 1 / fps) * fps), 0);
  return [...out].map(([frame, cost]) => ({ frame, cost })).sort((a, b) => a.frame - b.frame);
}

export function solveCuts(p: CutProblem): CutSolution {
  const n = p.shots.length;
  const { fps } = p;
  const eps = 0.5 / fps;
  const until = Math.max(...p.ends.map((e) => e.frame));
  const base = cutPoints(p.words, fps, until, p.leadSec);
  const costAt = new Map(base.map((c) => [c.frame, c.cost]));
  for (const f of [...(p.extra ?? []), ...p.targets.map((t) => t.fixed ?? 0)]) if (f > 0 && f < until && !costAt.has(f)) costAt.set(f, 0);
  const pts = [...costAt.keys()].filter((f) => f < until).sort((a, b) => a - b);
  const gapCost = pts.map((f) => costAt.get(f)!);
  const m = pts.length;
  const musts = p.shots.map((s, k) => (s.must && s.span ? { k, a: s.span[0], b: s.span[1] } : null)).filter((x): x is { k: number; a: number; b: number } => !!x);

  const bad = (k: number, a: number, b: number) => {
    const s = p.shots[k]!;
    const L = (b - a) / fps;
    if (L < p.minSec - eps || L > s.maxSec + eps) return true;
    return s.must && !!s.span && (a / fps > s.span[0] - 0.02 || b / fps < s.span[1] + 0.02);
  };
  const seg = (k: number, a: number, b: number): number => {
    const s = p.shots[k]!;
    const A = a / fps;
    const B = b / fps;
    const L = B - A;
    let c = 0;
    if (L < p.minSec - eps) c += 60 + 80 * (p.minSec - L);
    if (L > s.maxSec + eps) c += 60 + 80 * (L - s.maxSec);
    else if (L > s.softMaxSec + eps) c += 1.5 + 5 * (L - s.softMaxSec);
    if (L < s.lo) c += 0.6 * ((s.lo - L) / 0.4) ** 2;
    if (L > s.hi) c += 0.8 * ((L - s.hi) / 0.6) ** 2;
    if (L > s.hardMax) c += 4 + 6 * (L - s.hardMax);
    if (s.want !== null) c += s.wantWeight * ((L - s.want) / 0.5) ** 2;
    if (s.span) {
      const [x, y] = s.span;
      const share = Math.max(0, Math.min(B, y) - Math.max(A, x)) / Math.max(0.1, y - x);
      if (s.must) {
        if (A > x - 0.02 || B < y + 0.02) c += 200 + 100 * (Math.max(0, A - x) + Math.max(0, y - B));
      } else if (s.shares > 1) c += 4 * (1 / s.shares - share);
      else {
        c += 4 * (1 - Math.min(1, share)) ** 1.5;
        if (share < 0.36) c += 25;
        else if (share < 0.62) c += 2.5;
      }
    }
    for (const d of musts) if (d.k !== k) c += 100 * Math.max(0, Math.min(B, d.b) - Math.max(A, d.a));
    return c;
  };
  const cut = (k: number, j: number): number => {
    const t = p.targets[k - 1]!;
    const f = pts[j]!;
    if (t.fixed !== null && t.fixed !== undefined) return f === t.fixed ? 0 : Infinity;
    let c = gapCost[j]!;
    if (t.at !== null) {
      const d = f / fps - t.at;
      c += (d > 0 ? t.late : t.early) * (Math.abs(d) + 0.8 * d * d);
    }
    return c;
  };

  if (n === 1) {
    let best = p.ends[0]!;
    let bestCost = Infinity;
    for (const e of p.ends) {
      const c = seg(0, 0, e.frame) + e.cost;
      if (c < bestCost) {
        best = e;
        bestCost = c;
      }
    }
    return { frames: [0, best.frame], cost: bestCost, violations: bad(0, 0, best.frame) ? [0] : [] };
  }
  // בסרט ארוך לא בודקים מקטעים ענקיים (אף פעם לא הפתרון), אלא אם אין חומר אחר
  const wide = m * m * n > 4e7 ? Math.max(20 * fps, ...p.shots.map((s) => (Number.isFinite(s.maxSec) ? s.maxSec + 4 : 12) * fps)) : Infinity;
  let cur = new Float64Array(m).fill(Infinity);
  const back: Int32Array[] = [];
  for (let j = 0; j < m; j++) {
    const t = cut(1, j);
    if (t < Infinity) cur[j] = seg(0, 0, pts[j]!) + t;
  }
  back.push(new Int32Array(m).fill(-1));
  for (let k = 2; k < n; k++) {
    const next = new Float64Array(m).fill(Infinity);
    const bk = new Int32Array(m).fill(-1);
    for (let j = 0; j < m; j++) {
      const t = cut(k, j);
      if (t === Infinity) continue;
      for (let i = j - 1; i >= 0; i--) {
        if (pts[j]! - pts[i]! > wide) break;
        if (cur[i] === Infinity) continue;
        const c = cur[i]! + t;
        if (c >= next[j]! + 12) continue; // רק שכר חיובי קטן אפשרי בהמשך: לא ישתפר
        const total = c + seg(k - 1, pts[i]!, pts[j]!);
        if (total < next[j]!) {
          next[j] = total;
          bk[j] = i;
        }
      }
    }
    back.push(bk);
    cur = next;
  }
  let bestCost = Infinity;
  let bestI = -1;
  let bestEnd = p.ends[0]!.frame;
  for (const e of p.ends) {
    for (let i = m - 1; i >= 0; i--) {
      if (cur[i] === Infinity || pts[i]! >= e.frame) continue;
      if (e.frame - pts[i]! > wide) break;
      const total = cur[i]! + seg(n - 1, pts[i]!, e.frame) + e.cost;
      if (total < bestCost) {
        bestCost = total;
        bestI = i;
        bestEnd = e.frame;
      }
    }
  }
  if (bestI < 0) {
    // אין פתרון (נעילות סותרות): חלוקה שווה, שהבדיקות יסבירו
    const frames = Array.from({ length: n + 1 }, (_, i) => Math.round((until * i) / n));
    return { frames, cost: Infinity, violations: p.shots.map((_, i) => i) };
  }
  const frames = [bestEnd];
  for (let k = n - 1, i = bestI; k >= 1; k--) {
    frames.unshift(pts[i]!);
    i = back[k - 1]![i]!;
  }
  frames.unshift(0);
  const violations = p.shots.map((_, k) => k).filter((k) => bad(k, frames[k]!, frames[k + 1]!));
  return { frames, cost: bestCost, violations };
}

/** סופים אפשריים: אחרי המילה האחרונה. overlap = כמה כרטיס הסיום חופף לשוט האחרון */
export function endChoices(endSec: number, fps: number, o: { card: boolean; overlapSec: number; trailSec?: number }): Array<{ frame: number; cost: number }> {
  const out: Array<{ frame: number; cost: number }> = [];
  const trail = o.trailSec ?? 0;
  const extra = o.card ? o.overlapSec : 0;
  const first = Math.ceil((endSec + (o.card ? 0.05 : 0.4)) * fps);
  const last = Math.ceil((endSec + (o.card ? 0.4 : 1.2) + 2.2 + trail) * fps);
  for (let f = first; f <= last; f += f - first < fps * 0.6 ? 1 : 3) {
    const x = f / fps - endSec;
    const near = o.card ? 0.4 : 1.2;
    const free = near + trail;
    const ideal = o.card ? 0.15 : 0.8;
    // שוטים שקטים אחרי המילה האחרונה מאריכים רק כמה שצריך
    const cost = Math.abs(Math.min(x, near) - ideal) * 0.3 + Math.max(0, Math.min(x, free) - near) * 0.35 + Math.max(0, x - free) * 2;
    out.push({ frame: f + Math.round(extra * fps), cost });
  }
  return out.length ? out : [{ frame: Math.max(1, first + Math.round(extra * fps)), cost: 0 }];
}
