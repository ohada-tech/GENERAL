/**
 * איפה בקריינות נאמרת כל שורה: התאמת טקסט (שורות של שוטים) למילים מתוזמנות. טהור, בלי שרת.
 * עובד גם כשהכתיב שונה מעט (כתיב מלא / חסר, ניקוד, מספר בספרות מול מילה) וגם כשמילה הושמטה או נוספה.
 */
export interface TimedWord {
  text: string;
  start: number;
  end: number;
}

const FINALS: Record<string, string> = { ך: 'כ', ם: 'מ', ן: 'נ', ף: 'פ', ץ: 'צ' };

/** מילים להשוואה: בלי ניקוד, פיסוק, גרשיים ואותיות סופיות */
export function edlTokens(text: string): string[] {
  return text
    .replace(/[־\-‐-―/\\|]+/g, ' ')
    .replace(/[֑-ׇ]/g, '')
    .replace(/['"`´׳״‘’“”]/g, '')
    .toLowerCase()
    .replace(/(\d)([%₪$€])/g, '$1 $2')
    .replace(/[^\p{L}\p{N}%₪$€]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => t.replace(/[ךםןףץ]/g, (c) => FINALS[c]!));
}

/** מספרים ויחידות: כך "10" בתסריט מתאים ל"עשר" בתמלול (המפתחות בלי אותיות סופיות) */
const SAME: Record<string, string> = {
  אפס: '0', אחד: '1', אחת: '1', שניימ: '2', שתיימ: '2', שלוש: '3', שלושה: '3', ארבע: '4', ארבעה: '4', חמש: '5', חמישה: '5', חמשה: '5',
  שש: '6', שישה: '6', ששה: '6', שבע: '7', שבעה: '7', שמונה: '8', תשע: '9', תשעה: '9', עשר: '10', עשרה: '10', עשרימ: '20', שלושימ: '30',
  ארבעימ: '40', חמישימ: '50', שישימ: '60', ששימ: '60', שבעימ: '70', שמונימ: '80', תשעימ: '90', מאה: '100', מאתיימ: '200', אלפ: '1000', אלפיימ: '2000',
  אחוז: '%', אחוזימ: '%', שקל: '₪', שקלימ: '₪', דולר: '$', דולרימ: '$',
};

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length]!;
}

const NUMERIC = /^\d+$/;

/** 1 = אותה מילה, 0 = שונה לגמרי */
export function tokenSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const x = SAME[a] ?? a;
  const y = SAME[b] ?? b;
  if (x === y) return 0.97;
  if (NUMERIC.test(x) || NUMERIC.test(y)) return 0;
  const sa = a.replace(/[וי]/g, '');
  const sb = b.replace(/[וי]/g, '');
  if (sa.length >= 2 && sa === sb) return 0.92;
  const max = Math.max(a.length, b.length);
  if (max <= 2 || Math.abs(a.length - b.length) > max * 0.5) return 0;
  const s = 1 - editDistance(a, b) / max;
  return s >= 0.5 ? s * 0.9 : 0;
}

const GAP = -0.45;
const MISMATCH = -0.8;
/** דמיון שמתחתיו זו לא אותה מילה */
const MATCH_AT = 0.5;

/** לכל מילה ב-a — המילה התואמת לה ב-b, או 1-. התאמה גלובלית ששומרת על הסדר */
export function alignTokens(a: string[], b: string[]): Int32Array {
  const n = a.length;
  const m = b.length;
  const out = new Int32Array(n).fill(-1);
  if (!n || !m || n * m > 9_000_000) return out;
  const memo = new Map<string, Map<string, number>>();
  const sim = (x: string, y: string) => {
    let row = memo.get(x);
    if (!row) memo.set(x, (row = new Map()));
    let v = row.get(y);
    if (v === undefined) row.set(y, (v = tokenSimilarity(x, y)));
    return v;
  };
  const W = m + 1;
  const score = new Float32Array((n + 1) * W);
  const from = new Uint8Array((n + 1) * W); // 1 = אלכסון, 2 = דילוג ב-a, 3 = דילוג ב-b
  for (let i = 1; i <= n; i++) {
    score[i * W] = i * GAP;
    from[i * W] = 2;
  }
  for (let j = 1; j <= m; j++) {
    score[j] = j * GAP;
    from[j] = 3;
  }
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const s = sim(a[i - 1]!, b[j - 1]!);
      const diag = score[(i - 1) * W + j - 1]! + (s >= MATCH_AT ? 2 * s - 1 : MISMATCH);
      const up = score[(i - 1) * W + j]! + GAP;
      const left = score[i * W + j - 1]! + GAP;
      const best = Math.max(diag, up, left);
      score[i * W + j] = best;
      from[i * W + j] = best === diag ? 1 : best === up ? 2 : 3;
    }
  }
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    const f = from[i * W + j];
    if (f === 1) {
      if (sim(a[i - 1]!, b[j - 1]!) >= MATCH_AT) out[i - 1] = j - 1;
      i--;
      j--;
    } else if (f === 2) i--;
    else j--;
  }
  return out;
}

export interface LineSpan {
  /** המילה הראשונה והאחרונה של השורה (אינדקס ב-words) */
  first: number;
  last: number;
  /** כמה ממילות השורה נמצאו בפועל (0–1) */
  coverage: number;
}

const SENTENCE_END = /[.!?…]["'׳״”]?$/;

/** לכל שורה — איפה היא נאמרת במילים, לפי הסדר. null = לא נמצאה (או שורה ריקה) */
export function alignNarration(lines: string[], words: TimedWord[]): Array<LineSpan | null> {
  const a: string[] = [];
  const size = lines.map((l) => {
    const t = edlTokens(l);
    a.push(...t);
    return t.length;
  });
  const b: string[] = [];
  const bWord: number[] = [];
  words.forEach((w, i) =>
    edlTokens(w.text).forEach((t) => {
      b.push(t);
      bWord.push(i);
    }),
  );
  const out: Array<LineSpan | null> = lines.map(() => null);
  if (!a.length || !b.length) return out;
  const hit = alignTokens(a, b);
  const head: number[] = lines.map(() => 0);
  const tail: number[] = lines.map(() => 0);
  let base = 0;
  lines.forEach((_, li) => {
    const n = size[li]!;
    const found: Array<[number, number]> = [];
    for (let p = 0; p < n; p++) if (hit[base + p]! >= 0) found.push([p, hit[base + p]!]);
    base += n;
    if (!found.length) return;
    // התאמה מקרית של מילה נפוצה רחוק מהשורה לא מותחת אותה: נשאר הגוש הגדול
    let cluster: Array<[number, number]> = [];
    let cur: Array<[number, number]> = [found[0]!];
    for (let k = 1; k < found.length; k++) {
      const drift = found[k]![1] - found[k - 1]![1] - (found[k]![0] - found[k - 1]![0]);
      if (drift > 5) {
        if (cur.length > cluster.length) cluster = cur;
        cur = [];
      }
      cur.push(found[k]!);
    }
    if (cur.length > cluster.length) cluster = cur;
    const coverage = cluster.length / n;
    if (n <= 2 ? cluster.length < n : coverage < 0.34) return;
    out[li] = { first: bWord[cluster[0]![1]]!, last: bWord[cluster.at(-1)![1]]!, coverage };
    head[li] = cluster[0]![0];
    tail[li] = n - 1 - cluster.at(-1)![0];
  });
  // מילים שנשארו בין שתי שורות: לשורה שלא נמצאה ביניהן, או לפי השקט הגדול
  const known = lines.map((_, i) => i).filter((i) => out[i]);
  if (!known.length) return out;
  for (let k = 0; k < known.length - 1; k++) {
    const i = known[k]!;
    const j = known[k + 1]!;
    const s1 = out[i]!;
    const s2 = out[j]!;
    if (s2.first <= s1.last) s2.first = Math.min(s1.last + 1, s2.last); // שתי שורות על אותה מילה
    const free = s2.first - s1.last - 1;
    if (free <= 0) continue;
    const lost = lines.map((_, x) => x).filter((x) => x > i && x < j && size[x]! > 0);
    const spare = free - Math.min(free, tail[i]!) - head[j]!;
    if (lost.length && spare >= Math.max(1, 0.4 * lost.reduce((t, x) => t + size[x]!, 0))) {
      // שורות שהתמלול עיוות לגמרי: המילים שביניהן שלהן, לפי היחס ביניהן
      let at = s1.last + 1 + Math.min(free, tail[i]!);
      const until = s2.first - 1 - head[j]!;
      const total = lost.reduce((t, x) => t + size[x]!, 0);
      const room = until - at + 1;
      lost.forEach((x, q) => {
        const take = q === lost.length - 1 ? until - at + 1 : Math.max(1, Math.round((room * size[x]!) / total));
        if (take < 1 || at > until) return;
        out[x] = { first: at, last: Math.min(until, at + take - 1), coverage: 0 };
        at += take;
      });
      s1.last += Math.min(free, tail[i]!);
      s2.first -= head[j]!;
      continue;
    }
    const want = s2.first - Math.min(head[j]!, free);
    let best = s1.last + 1;
    let bestScore = -Infinity;
    for (let w = s1.last + 1; w <= s2.first; w++) {
      const gap = words[w]!.start - words[w - 1]!.end;
      const score = Math.min(0.6, gap) * 4 + (SENTENCE_END.test(words[w - 1]!.text.trim()) ? 0.4 : 0) - 0.3 * Math.abs(w - want);
      if (score > bestScore) {
        bestScore = score;
        best = w;
      }
    }
    s1.last = best - 1;
    s2.first = best;
  }
  const firstKnown = known[0]!;
  if (!lines.some((_, x) => x < firstKnown && size[x]! > 0)) out[firstKnown]!.first = 0;
  const lastKnown = known.at(-1)!;
  if (!lines.some((_, x) => x > lastKnown && size[x]! > 0)) out[lastKnown]!.last = words.length - 1;
  return out;
}

/** מילה ישנה ← המילה המקבילה בהקלטה חדשה (כשהקריינות הוחלפה). 1- = אין מקבילה */
export function mapWordIndexes(before: TimedWord[], after: TimedWord[]): number[] {
  const same = before.length === after.length && before.every((w, i) => edlTokens(w.text).join(' ') === edlTokens(after[i]!.text).join(' '));
  if (same) return before.map((_, i) => i);
  const a: string[] = [];
  const aw: number[] = [];
  before.forEach((w, i) => edlTokens(w.text).forEach((t) => (a.push(t), aw.push(i))));
  const b: string[] = [];
  const bw: number[] = [];
  after.forEach((w, i) => edlTokens(w.text).forEach((t) => (b.push(t), bw.push(i))));
  const hit = alignTokens(a, b);
  const out = before.map(() => -1);
  hit.forEach((h, i) => {
    if (h >= 0 && out[aw[i]!] === -1) out[aw[i]!] = bw[h]!;
  });
  return out;
}
