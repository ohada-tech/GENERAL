/**
 * השוואת טקסטים קצרים בעברית ובאנגלית (כללים, לקחים, הערות): מתעלמים מניקוד, גרשיים, אותיות סופיות,
 * תחיליות (ו ה ב ל מ ש כ) וסיומות נפוצות, כדי לזהות שאותו דבר נאמר פעמיים בניסוח אחר.
 */
const FINALS: Record<string, string> = { ך: 'כ', ם: 'מ', ן: 'נ', ף: 'פ', ץ: 'צ' };

/** בלי ניקוד, גרשיים ואותיות סופיות, באותיות קטנות */
export const plain = (s: string): string =>
  s
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/["'`׳״“”‘’]/g, '')
    .toLowerCase()
    .replace(/[ךםןףץ]/g, (c) => FINALS[c]);

/** מפתח להשוואת שמות: אותיות וספרות בלבד */
export const nameKey = (s: string): string => plain(s).replace(/[^\p{L}\p{N}]+/gu, '');

const list = (s: string) => new Set(s.split(/\s+/).filter(Boolean).map(plain));
const STOP = list(
  'של את על עם אל גם או כי אם זה זו זאת הוא היא הם הן יש כל כמו עד מן לפי כדי בין אחרי לפני אך אבל רק כבר עוד מאוד צריך צריכה צריכים להיות יהיה תהיה ' +
    'תמיד חובה חייב חייבת חייבים מותר the a an of to in on and or is are be must should always with for by at from it this that only',
);
/** מילות שלילה: קובעות את כיוון הכלל ולא את הנושא שלו */
const NEG = list('לא אין אינו אינה אינם אינן בלי ללא בלא מבלי אסור אסורה אסורים להימנע no not never without dont avoid forbidden banned cannot cant nor');

const PREFIX = new Set([...'והבלמשכ']);
const SUFFIX = ['יות', 'ימ', 'ות', 'ית', 'ה', 'ת', 'י'];
const MIN = 3;

/** כל הצורות הסבירות של מילה (עם ובלי תחילית / סיומת): שתי מילים זהות אם יש להן צורה משותפת */
export function wordForms(w: string, prefixes = 2): string[] {
  if (!/^[א-ת]/.test(w)) return w.length > MIN && /[^s]s$/.test(w) ? [w, w.slice(0, -1)] : [w];
  const out = new Set<string>();
  let cur = w.replace(/יי/g, 'י').replace(/וו/g, 'ו');
  for (let i = 0; i <= prefixes; i++) {
    out.add(cur);
    for (const s of SUFFIX) if (cur.endsWith(s) && cur.length - s.length >= MIN) out.add(cur.slice(0, -s.length));
    if (!PREFIX.has(cur[0]) || cur.length - 1 < MIN) break;
    cur = cur.slice(1);
  }
  return [...out];
}

export const wordsOf = (s: string): string[] => plain(s).match(/\d+(?:[.:,]\d+)*|\p{L}+/gu) ?? [];

/** האם ביטוי מופיע בטקסט: מילים שלמות וברצף, עם תחיליות וסיומות בעברית */
export function phraseMatcher(text: string): (phrase: string) => boolean {
  const seq = wordsOf(text).map((w) => new Set(wordForms(w)));
  return (phrase) => {
    const k = wordsOf(phrase).map((w) => wordForms(w, 0));
    return k.length > 0 && seq.some((_, i) => k.every((forms, j) => forms.some((f) => seq[i + j]?.has(f))));
  };
}

export interface Toks {
  /** לכל מילת תוכן: הצורות שלה */
  words: string[][];
  index: Set<string>;
  nums: Set<string>;
  /** האם הכלל שולל (לא, בלי, אסור) */
  neg: boolean;
}

const cache = new Map<string, Toks>();

export function toks(text: string): Toks {
  const hit = cache.get(text);
  if (hit) return hit;
  const t: Toks = { words: [], index: new Set(), nums: new Set(), neg: false };
  for (const w of wordsOf(text)) {
    if (/^\d/.test(w)) t.nums.add(w);
    else if (NEG.has(w) || (/^[וש]/.test(w) && NEG.has(w.slice(1)))) t.neg = true;
    else if (w.length < 2 || STOP.has(w) || (PREFIX.has(w[0]) && STOP.has(w.slice(1)))) continue;
    else {
      const f = wordForms(w);
      if (f.some((x) => t.index.has(x))) continue; // אותה מילה בהטיה אחרת
      t.words.push(f);
      for (const x of f) t.index.add(x);
    }
  }
  if (cache.size > 4000) cache.clear();
  cache.set(text, t);
  return t;
}

export interface Overlap {
  shared: number;
  jaccard: number;
  /** איזה חלק מ-a נמצא ב-b, ולהפך */
  inA: number;
  inB: number;
}

export function overlap(a: Toks, b: Toks, withNums = true): Overlap {
  let shared = 0;
  for (const f of a.words) if (f.some((x) => b.index.has(x))) shared++;
  let na = a.words.length;
  let nb = b.words.length;
  if (withNums) {
    for (const n of a.nums) if (b.nums.has(n)) shared++;
    na += a.nums.size;
    nb += b.nums.size;
  }
  shared = Math.min(shared, nb);
  const union = na + nb - shared;
  return { shared, jaccard: union ? shared / union : 0, inA: na ? shared / na : 0, inB: nb ? shared / nb : 0 };
}

/** לכל צד יש מספר שאין לצד השני (2 שניות מול 3 שניות) */
export const numsDiffer = (a: Toks, b: Toks): boolean => [...a.nums].some((n) => !b.nums.has(n)) && [...b.nums].some((n) => !a.nums.has(n));

/** אותו כיוון ואותם מספרים (לא היפוך של הכלל ולא ערך אחר) */
export const sameDirection = (a: Toks, b: Toks): boolean => a.neg === b.neg && !numsDiffer(a, b);

export const JACCARD = 0.6;
export const CONTAINED = 0.8;

/** האם a רק חוזר על מה ש-b כבר אומר */
export function repeats(a: string, b: string): boolean {
  const ta = toks(a);
  const tb = toks(b);
  if (!sameDirection(ta, tb)) return false;
  const o = overlap(ta, tb);
  if (o.shared < 2) return o.jaccard === 1 || (!ta.words.length && !ta.nums.size && plain(a) === plain(b));
  return o.jaccard >= JACCARD || (o.inA >= CONTAINED && o.shared >= MIN);
}

/** חיפוש מהיר: על איזה מהטקסטים השאילתה חוזרת (האינדקס שלו, או -1) */
export function repeatFinder(texts: readonly string[]): (query: string) => number {
  const post = new Map<string, number[]>();
  const add = (k: string, i: number) => {
    const l = post.get(k);
    if (!l) post.set(k, [i]);
    else if (l[l.length - 1] !== i) l.push(i);
  };
  texts.forEach((t, i) => {
    const k = toks(t);
    for (const f of k.index) add(f, i);
    for (const n of k.nums) add(`#${n}`, i);
  });
  return (query) => {
    const q = toks(query);
    const hits = new Map<number, number>();
    const count = (keys: string[]) => {
      const mine = new Set<number>();
      for (const k of keys) for (const i of post.get(k) ?? []) mine.add(i);
      for (const i of mine) hits.set(i, (hits.get(i) ?? 0) + 1);
    };
    for (const f of q.words) count(f);
    for (const n of q.nums) count([`#${n}`]);
    const best = [...hits].sort((x, y) => y[1] - x[1]).slice(0, 30);
    for (const [i] of best) if (repeats(query, texts[i])) return i;
    return -1;
  };
}
