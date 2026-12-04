/**
 * התסריט מול מה שנשמע: נרמול עברית, מספרים, דמיון צלילי, התאמה מילה במילה, ותזמון לכל מילה בתסריט.
 * הטקסט תמיד מהתסריט, הזמנים תמיד מההקלטה. טהור: בלי מסד ובלי רשת.
 */

/** סימן ניקוד או טעם אחד (בלי מקף עברי, שהוא פיסוק) */
export const ONE_MARK = '[\\u0591-\\u05BD\\u05BF\\u05C1\\u05C2\\u05C4\\u05C5\\u05C7]';
export const NIKUD = new RegExp(ONE_MARK, 'g');

const FINALS: Record<string, string> = { ך: 'כ', ם: 'מ', ן: 'נ', ף: 'פ', ץ: 'צ' };
const fold = (s: string) => s.replace(/[ךםןףץ]/g, (c) => FINALS[c]!);

/* ---------- מילה ← חלקים להשוואה ---------- */

/** word = מילה · num = מספר בספרות · sym = סימן (% ₪ +) · hard = כתובת אתר / מייל, שאי אפשר להשוות אות באות */
export interface Part {
  n: string;
  kind: 'word' | 'num' | 'sym' | 'hard';
}

const URL_LIKE = /^(?:https?:\/\/|www\.)|@[a-z0-9]|[a-z0-9-]+\.(?:co|com|net|org|io|ai|me|il|info|shop|store|app|tv)(?:$|[./?])/;
const MONEY = new Set(['₪', '$', '€', '£']);
const PIECES = /\d+(?:\.\d+)?|[a-z]+|[א-ת]+|[%₪$€£&+*#@]|\p{L}+/gu;

/** בלי ניקוד, גרשיים ואותיות סופיות; מספרים וסימנים כחלקים נפרדים ("20%" ← 20, %) */
export function wordParts(raw: string): Part[] {
  const s = raw.normalize('NFKC').replace(NIKUD, '').toLowerCase();
  const bare = s.replace(/^[^\p{L}\p{N}@*#+$₪€£]+|[^\p{L}\p{N}%₪$€£+]+$/gu, '');
  if (/[a-z]/.test(bare) && URL_LIKE.test(bare)) return [{ n: bare.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[^\p{L}\p{N}]/gu, ''), kind: 'hard' }];
  const clean = s
    .replace(/ש["״”“]ח/g, ' ₪ ')
    .replace(/['"׳״’‘“”`´]/g, '')
    .replace(/(\d),(?=\d{3}(?!\d))/g, '$1');
  const out: Part[] = [];
  for (const m of clean.matchAll(PIECES)) {
    const t = m[0];
    if (/^\d/.test(t)) out.push({ n: String(Number(t)) === t || t.length > 15 ? t : /^0\d/.test(t) ? t : String(Number(t)), kind: 'num' });
    else if (/^[%₪$€£&+*#@]$/.test(t)) out.push({ n: t, kind: 'sym' });
    else out.push({ n: fold(t), kind: 'word' });
  }
  // "₪50" נאמר "חמישים שקל": הסימן אחרי המספר
  for (let i = 0; i + 1 < out.length; i++) {
    if (MONEY.has(out[i]!.n) && out[i + 1]!.kind === 'num') {
      [out[i], out[i + 1]] = [out[i + 1]!, out[i]!];
      i++;
    }
  }
  return out;
}

/** מילות קישור: החלפה או השמטה שלהן היא אזהרה ולא פסילה. שלילה וכמות הן תוכן */
const LIGHT = new Set(
  (
    'של את על עם גם כי אם או זה זו זאת הוא היא הם הן כל מה אז אבל כמו כדי עד מן לך לכם לכן לי לו לה לנו להם בו בה בהם אותו אותה אותם אותך אותנו ' +
    'אני אתה אתם אנחנו יש הנה כבר עוד פה כאן שם שלך שלכם שלו שלה שלי שלנו שלהם איך מי וגם ואת ועל ועם ואם וזה ושל שזה שאת כשאת בין ליד ידי פי ' +
    'the a an of to in on at for and or is are it its that this with as your you we our be so but by from'
  )
    .split(' ')
    .map(fold),
);
const isLight = (p: Part) => p.kind === 'word' && (LIGHT.has(p.n) || (p.n.length === 1 && /[א-ת]/.test(p.n)));

/* ---------- מספרים ---------- */

const ONES: Record<string, number> = {
  אפס: 0, אחד: 1, אחת: 1, שניימ: 2, שנימ: 2, שתיימ: 2, שתימ: 2, שני: 2, שתי: 2, שלוש: 3, שלושה: 3, שלושת: 3, ארבע: 4, ארבעה: 4, ארבעת: 4, חמש: 5, חמישה: 5, חמשה: 5, חמשת: 5,
  שש: 6, שישה: 6, ששה: 6, ששת: 6, שבע: 7, שבעה: 7, שבעת: 7, שמונה: 8, שמונת: 8, תשע: 9, תשעה: 9, תשעת: 9,
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
};
const TEENS: Record<string, number> = { ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 };
const TENS: Record<string, number> = {
  עשרימ: 20, שלושימ: 30, ארבעימ: 40, חמישימ: 50, חמשימ: 50, שישימ: 60, ששימ: 60, שבעימ: 70, שמונימ: 80, תשעימ: 90,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};
const BIG: Record<string, number> = { אלפ: 1e3, אלפימ: 1e3, מיליונ: 1e6, מיליוני: 1e6, מיליארד: 1e9, thousand: 1e3, million: 1e6, billion: 1e9 };
const NUMBER_WORD = new Set([...Object.keys(ONES), ...Object.keys(TEENS), ...Object.keys(TENS), ...Object.keys(BIG), 'עשר', 'עשרה', 'עשרת', 'מאה', 'מאת', 'מאתיימ', 'מאתימ', 'מאות', 'אלפיימ', 'חצי', 'רבע', 'נקודה', 'hundred', 'and', 'point', 'half']);
const bareNumber = (t: string) => (NUMBER_WORD.has(t) ? t : /^ו./.test(t) && NUMBER_WORD.has(t.slice(1)) ? t.slice(1) : null);

/** הערך של רצף מילים שהוא כולו מספר אחד ("עשרים וחמש", "3.5", "אלפיים עשרים ושש"); אחרת null */
export function parseNumber(tokens: string[]): number | null {
  let total = 0;
  let cur = 0;
  let any = false;
  let frac = '';
  let decimal = false;
  for (const [k, raw] of tokens.entries()) {
    if (/^\d+(\.\d+)?$/.test(raw)) {
      if (decimal) frac += raw.replace('.', '');
      else if (cur) return null;
      else cur = Number(raw);
      any = true;
      continue;
    }
    const t = bareNumber(raw);
    if (!t) return null;
    if (t === 'נקודה' || t === 'point') {
      if (!any || decimal) return null;
      decimal = true;
      continue;
    }
    if (decimal) {
      if (!(t in ONES)) return null;
      frac += String(ONES[t]);
      continue;
    }
    if (t === 'and') {
      if (!any || k === tokens.length - 1) return null;
      continue;
    }
    if (t === 'חצי' || t === 'half') {
      if (k !== tokens.length - 1) return null;
      return total + cur + 0.5;
    }
    if (t === 'רבע') {
      if (k !== tokens.length - 1) return null;
      return total + cur + 0.25;
    }
    if (t in ONES) {
      if (cur % 10 !== 0 || (cur % 100 === 10 && ONES[t] !== 0) || (ONES[t] === 0 && tokens.length > 1)) return null;
      cur += ONES[t]!;
    } else if (t in TEENS) {
      if (cur % 100 !== 0) return null;
      cur += TEENS[t]!;
    } else if (t === 'עשר' || t === 'עשרה' || t === 'עשרת') {
      if (cur % 100 >= 10) return null;
      cur += 10;
    } else if (t in TENS) {
      if (cur % 100 !== 0) return null;
      cur += TENS[t]!;
    } else if (t === 'מאה' || t === 'מאת') {
      if (cur % 1000 !== 0) return null;
      cur += 100;
    } else if (t === 'מאתיימ' || t === 'מאתימ') {
      if (cur % 1000 !== 0) return null;
      cur += 200;
    } else if (t === 'מאות' || t === 'hundred') {
      if (cur < 1 || cur > 9) return null;
      cur *= 100;
    } else if (t === 'אלפיימ') {
      if (total || cur) return null;
      total += 2000;
    } else {
      const unit = BIG[t]!;
      // "אלפים" לבד הוא לא מספר, "אלף" ו"מיליון" כן
      if (!cur && t === 'אלפימ') return null;
      total += (cur || 1) * unit;
      cur = 0;
    }
    any = true;
  }
  if (!any || (decimal && !frac)) return null;
  return decimal ? Number(`${total + cur}.${frac}`) : total + cur;
}

/** ספרה אחר ספרה ("כוכבית שתיים אפס שמונה אפס", "20 80") ← 2080 כטקסט; null כשיש שם משהו שאינו ספרה */
function digitString(tokens: string[]): string | null {
  let out = '';
  for (const raw of tokens) {
    if (/^\d+$/.test(raw)) out += raw;
    else if (raw in ONES) out += String(ONES[raw]);
    else {
      const v = parseNumber([raw]);
      if (v === null || !Number.isInteger(v)) return null;
      out += String(v);
    }
  }
  return out || null;
}

const SYMBOL_NAMES: Record<string, string> = {
  אחוז: '%', אחוזימ: '%', percent: '%', שקל: '₪', שקלימ: '₪', שח: '₪', shekel: '₪', shekels: '₪', דולר: '$', דולרימ: '$', dollar: '$', dollars: '$',
  יורו: '€', אירו: '€', euro: '€', euros: '€', פאונד: '£', פלוס: '+', plus: '+', כוכבית: '*', star: '*', סולמית: '#', האשטג: '#', hashtag: '#', שטרודל: '@', אנד: '&', and: '&',
};

/* ---------- דמיון ---------- */

const SUBS: Record<string, number> = {};
const pair = (pairs: string, cost: number) => {
  for (const p of pairs.split(' ')) SUBS[p[0]! + p[1]!] = SUBS[p[1]! + p[0]!] = cost;
};
// נשמעות זהה בעברית של היום
pair('אע טת כק כח', 0.05);
pair('בו סש אה עה', 0.3);
pair('קח דט דת בפ גק זס סצ צז מנ', 0.5);
const MATRES = new Set(['ו', 'י']);
const WEAK = new Set(['א', 'ה', 'ע']);

/** מרחק כתיב משוקלל: אותיות שנשמעות אותו דבר כמעט לא עולות, אמות קריאה עולות חצי */
function hebrewDistance(a: string, b: string): number {
  const short = Math.max(a.length, b.length) <= 3;
  const gap = (c: string, last: boolean) => (MATRES.has(c) ? (last ? 0.8 : short ? 0.75 : 0.5) : WEAK.has(c) ? 0.5 : 1);
  let prev = [0];
  for (let j = 1; j <= b.length; j++) prev[j] = prev[j - 1]! + gap(b[j - 1]!, j === b.length);
  for (let i = 1; i <= a.length; i++) {
    const cur = [prev[0]! + gap(a[i - 1]!, i === a.length)];
    for (let j = 1; j <= b.length; j++) {
      const x = a[i - 1]!;
      const y = b[j - 1]!;
      const sub = x === y ? 0 : (SUBS[x + y] ?? 1);
      cur[j] = Math.min(prev[j - 1]! + sub, prev[j]! + gap(x, i === a.length), cur[j - 1]! + gap(y, j === b.length));
    }
    prev = cur;
  }
  return prev[b.length]!;
}

function plainDistance(a: string, b: string, sub: (x: string, y: string) => number = (x, y) => (x === y ? 0 : 1)): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + sub(a[i - 1]!, b[j - 1]!));
    prev = cur;
  }
  return prev[b.length]!;
}

/** כתיב מלא / חסר: אותה מילה עד כדי ו או י באמצע (לא בתחילתה ולא בסופה, שם זו מילה אחרת) */
export function sameSpelling(a: string, b: string): boolean {
  if (a === b) return true;
  const [s, l] = a.length <= b.length ? [a, b] : [b, a];
  const extra = l.length - s.length;
  if (!extra || extra > (l.length >= 6 ? 2 : 1)) return false;
  if (s[0] !== l[0] || s.at(-1) !== l.at(-1)) return false;
  if (s.length < 3 && l !== 'כול') return false;
  let i = 0;
  for (const c of l) {
    if (i < s.length && c === s[i]) i++;
    else if (!MATRES.has(c)) return false;
  }
  return i === s.length;
}

const PREFIX = /^ו?(?:לכש|כש|מש|ש)?(?:מה|[הבלמכ])?/;
const stemsOf = (w: string): string[] => {
  const p = PREFIX.exec(w)?.[0] ?? '';
  const out: string[] = [];
  for (let k = 1; k <= p.length; k++) if (w.length - k >= 3) out.push(w.slice(k));
  return out;
};
/** ההבדל הוא רק באות שימוש (הבית / בית / בבית) */
function onlyPrefixDiffers(a: string, b: string): number {
  const sa = stemsOf(a);
  const sb = stemsOf(b);
  if (sa.some((x) => sameSpelling(x, b)) || sb.some((x) => sameSpelling(x, a))) return 0.84;
  if (sa.some((x) => sb.some((y) => x.length === a.length - 1 && y.length === b.length - 1 && sameSpelling(x, y)))) return 0.8;
  return 0;
}

const LATIN2: Array<[string, string]> = [['sch', 'S'], ['tch', 'C'], ['sh', 'S'], ['ch', 'C'], ['th', 'T'], ['ph', 'P'], ['kh', 'K'], ['ck', 'K'], ['tz', 'C'], ['ts', 'C'], ['zz', 'Z'], ['wh', 'B'], ['qu', 'K']];
const LATIN1: Record<string, string> = { b: 'B', v: 'B', w: 'B', p: 'P', f: 'P', k: 'K', q: 'K', g: 'G', j: 'G', d: 'D', t: 'T', s: 'S', z: 'Z', l: 'L', m: 'M', n: 'N', r: 'R', x: 'KS' };
const HEB1: Record<string, string> = { ב: 'B', פ: 'P', כ: 'K', ק: 'K', ח: 'K', ג: 'G', ד: 'D', ט: 'T', ת: 'T', ס: 'S', ש: 'S', ז: 'Z', צ: 'C', ל: 'L', מ: 'M', נ: 'N', ר: 'R' };
/** שלד העיצורים כפי שנשמע, משותף לעברית ולאנגלית (brand ↔ ברנד) */
export function soundCode(word: string): string {
  let out = '';
  const w = fold(word.toLowerCase());
  for (let i = 0; i < w.length; ) {
    const two = LATIN2.find(([s]) => w.startsWith(s, i));
    if (two) {
      out += two[1];
      i += two[0].length;
      continue;
    }
    const c = w[i]!;
    if (c === 'ו') {
      const double = w[i + 1] === 'ו';
      if (double || i === 0) out += 'B';
      i += double ? 2 : 1;
      continue;
    }
    if (c === 'c') out += /[eiy]/.test(w[i + 1] ?? '') ? 'S' : 'K';
    else out += LATIN1[c] ?? HEB1[c] ?? (/\d/.test(c) ? c : '');
    i++;
  }
  return out.replace(/(.)\1+/g, '$1');
}
const NEAR_CODES = new Set(['CS', 'SC', 'CK', 'KC', 'KG', 'GK', 'BP', 'PB', 'TD', 'DT', 'SZ', 'ZS', 'MN', 'NM', 'GC', 'CG']);
/** דמיון צלילי גס (0–1), גם בין עברית לאנגלית */
export function soundSimilarity(a: string, b: string): number {
  const x = soundCode(a);
  const y = soundCode(b);
  const max = Math.max(x.length, y.length);
  if (!max || !x || !y) return 0;
  if (max === 1) return x === y ? 0.6 : 0;
  return 1 - plainDistance(x, y, (p, q) => (p === q ? 0 : NEAR_CODES.has(p + q) ? 0.5 : 1)) / max;
}

const isHeb = (s: string) => /[א-ת]/.test(s);
const isLat = (s: string) => /[a-z]/.test(s);
const NUMERIC = /^\d+(\.\d+)?$/;

const memo = new Map<string, number>();
/** 1 = אותה מילה, 0 = אין קשר. כתיב שונה לאותו צליל נחשב אותה מילה */
export function similarity(a: string, b: string): number {
  if (a === b) return 1;
  if (!a || !b) return 0;
  const key = `${a}|${b}`;
  const hit = memo.get(key);
  if (hit !== undefined) return hit;
  const v = rawSimilarity(a, b);
  if (memo.size > 60_000) memo.clear();
  memo.set(key, v);
  return v;
}

function rawSimilarity(a: string, b: string): number {
  const x = SYMBOL_NAMES[a] ?? a;
  const y = SYMBOL_NAMES[b] ?? b;
  if (x === y) return 0.97;
  if (NUMERIC.test(a) || NUMERIC.test(b)) {
    const p = NUMERIC.test(a) ? Number(a) : parseNumber([a]);
    const q = NUMERIC.test(b) ? Number(b) : parseNumber([b]);
    return p !== null && q !== null && p === q ? 0.97 : 0;
  }
  if (isHeb(a) && isHeb(b)) {
    if (sameSpelling(a, b)) return 0.96;
    // מספר בזכר ובנקבה (שלוש / שלושה) הוא אותו מספר
    const p = parseNumber([a]);
    if (p !== null && p === parseNumber([b])) return 0.92;
    const max = Math.max(a.length, b.length);
    const s = 1 - hebrewDistance(a, b) / max;
    return Math.max(s, onlyPrefixDiffers(a, b));
  }
  if (isLat(a) && isLat(b)) return Math.max(1 - plainDistance(a, b) / Math.max(a.length, b.length), soundSimilarity(a, b) * 0.9);
  if ((isHeb(a) && isLat(b)) || (isLat(a) && isHeb(b))) return soundSimilarity(a, b) * 0.97;
  return 0;
}

/* ---------- התסריט ---------- */

export interface ScriptWord {
  /** כמו בתסריט, עם הפיסוק שצמוד למילה */
  text: string;
  /** מיקום בטקסט של השורה */
  from: number;
  to: number;
  line: number;
  /** מה בא אחרי המילה: כלום, פסיק, או סוף משפט / שורה */
  after: 'none' | 'comma' | 'stop';
  cta: boolean;
  parts: Part[];
}

export interface ScriptLine {
  text: string;
  cta?: boolean;
}

const STOP_END = /[.!?…]+["'״׳”’)\]]*$/;
const COMMA_END = /[,;:–—-]+["'״׳”’)\]]*$/;

/** תגיות בימוי ([…]) לא נאמרות; מחליפים ברווחים כדי שהמיקומים בטקסט יישארו נכונים */
export const withoutTags = (text: string) => text.replace(/\[[^\]\n]{0,60}\]|<[^>\n]{0,80}>/g, (m) => ' '.repeat(m.length));

/** מילות התסריט לפי הסדר. סימן פיסוק שעומד לבד נצמד למילה שלפניו; מקף מפריד נשמט (הוא רק נשימה) */
export function scriptWords(lines: ScriptLine[]): ScriptWord[] {
  const out: ScriptWord[] = [];
  lines.forEach((line, li) => {
    const text = withoutTags(line.text);
    const first = out.length;
    for (const m of text.matchAll(/\S+/g)) {
      const raw = m[0];
      const from = m.index!;
      const parts = wordParts(raw);
      const prev = out.length > first ? out[out.length - 1]! : null;
      if (!parts.length) {
        if (!prev) continue;
        if (/^[.!?…,;:]+["'״׳”’)\]]*$/.test(raw)) {
          prev.text += raw;
          prev.after = STOP_END.test(raw) ? 'stop' : prev.after === 'stop' ? 'stop' : 'comma';
        } else if (prev.after === 'none' && /[–—-]/.test(raw)) prev.after = 'comma';
        continue;
      }
      out.push({ text: raw, from, to: from + raw.length, line: li, after: STOP_END.test(raw) ? 'stop' : COMMA_END.test(raw) ? 'comma' : 'none', cta: !!line.cta, parts });
    }
    if (out.length > first) out[out.length - 1]!.after = 'stop';
  });
  return out;
}

/* ---------- התאמה ---------- */

export interface HeardWord {
  text: string;
  start: number;
  end: number;
  p?: number;
  speaker?: string;
}

export type WordStatus = 'ok' | 'near' | 'wrong' | 'missing';

export interface WordResult {
  /** האינדקס במילות התסריט */
  i: number;
  status: WordStatus;
  sim: number;
  heard: string;
  start: number | null;
  end: number | null;
  p: number | null;
  /** מילת קישור בלבד */
  light: boolean;
  /** שם מותג / מילה שנכתבה אחרת ל-TTS: התמלול לא חייב לדעת לאיית אותה */
  loose: boolean;
  /** הושוותה לאיות שנשלח ל-TTS או כצירוף שלם */
  phrase: boolean;
}

export interface ExtraRun {
  /** אחרי איזו מילה בתסריט (1- = לפני הראשונה) */
  after: number;
  heard: string;
  count: number;
  start: number;
  end: number;
  light: boolean;
  /** חזרה על המילים שלידו (גמגום) */
  repeat: boolean;
}

export interface Alignment {
  words: WordResult[];
  extras: ExtraRun[];
  /** חלק התסריט שנשמע נכון (0–1), מילות קישור חצי משקל */
  matched: number;
}

export interface AlignOptions {
  /** לכל מילה בתסריט: להשוות בסלחנות (מותג, מונח, מילה שנכתבה אחרת) */
  loose?: boolean[];
  /** מילים from..to נשלחו ל-TTS בכתיב אחר */
  alts?: Array<{ from: number; to: number; say: string }>;
}

/** דמיון שממנו זו אותה מילה / כמעט אותה מילה / בכלל ניסיון לאותה מילה */
export const SAME_AT = 0.9;
export const NEAR_AT = 0.78;
const TRIED_AT = 0.4;

interface Unit extends Part {
  /** המילה שממנה בא החלק */
  w: number;
  light: boolean;
  loose: boolean;
}

interface Op {
  a: number;
  b: number;
  e: number;
  h: number;
  sim: number;
  phrase: boolean;
}

const OPTIONAL_SYM = new Set(['+', '&', '*', '#', '@']);
const missCost = (u: Unit) => (u.kind === 'sym' && OPTIONAL_SYM.has(u.n) ? 0.2 : u.light ? 0.45 : 0.7);
const subCost = (s: number) => (s >= NEAR_AT ? (1 - s) * 0.9 : s >= TRIED_AT ? 0.75 + (NEAR_AT - s) * 0.6 : 1.25);

/** התאמה גלובלית ששומרת על הסדר: מילה מול מילה, מילה שפוצלה או אוחדה, מספר בספרות מול מילים, כתיב שנשלח ל-TTS */
function alignUnits(E: Unit[], H: Unit[], alts: Map<number, Array<{ a: number; parts: Part[] }>>): Op[] {
  const n = E.length;
  const m = H.length;
  const W = m + 1;
  const cost = new Float32Array((n + 1) * W).fill(Infinity);
  const ops: Array<Op | null> = new Array((n + 1) * W).fill(null);
  const band = Math.max(40, Math.round(m * 0.3));
  const inBand = (i: number, j: number) => Math.abs(j - (n ? (i * m) / n : 0)) <= band || i === 0 || i === n;
  cost[0] = 0;
  const value = (list: Unit[]) => list.map((_, i) => {
    const row: Array<number | null> = [];
    for (let k = 1; k <= 6 && i + k <= list.length; k++) row.push(parseNumber(list.slice(i, i + k).map((u) => u.n)));
    return row;
  });
  const ev = value(E);
  const hv = value(H);
  const join = (list: Unit[] | Part[], from: number, k: number) => list.slice(from, from + k).map((u) => u.n).join('');
  const relax = (i: number, j: number, a: number, b: number, c: number, sim: number, phrase = false) => {
    if (i + a > n || j + b > m) return;
    const at = (i + a) * W + j + b;
    const total = cost[i * W + j]! + c;
    if (total < cost[at]! - 1e-7) {
      cost[at] = total;
      ops[at] = { a, b, e: i, h: j, sim, phrase };
    }
  };
  for (let i = 0; i <= n; i++) {
    for (let j = 0; j <= m; j++) {
      if (!Number.isFinite(cost[i * W + j]!) || !inBand(i, j)) continue;
      const e = E[i];
      const h = H[j];
      if (e) relax(i, j, 1, 0, missCost(e), 0);
      if (h) relax(i, j, 0, 1, missCost(h), 0);
      if (!e || !h) continue;
      if (e.kind === 'hard') {
        // כתובת אתר: נאמרת בכמה מילים, משווים רק צליל
        for (let b = 1; b <= 8 && j + b <= m; b++) {
          const s = soundSimilarity(e.n, join(H, j, b).replace(/נקודה|dot/g, ''));
          relax(i, j, 1, b, 0.15 + (1 - s) * 0.8, Math.max(s, 0.5), true);
        }
      }
      const s = e.loose ? Math.max(similarity(e.n, h.n), soundSimilarity(e.n, h.n) * 0.95) : similarity(e.n, h.n);
      relax(i, j, 1, 1, e.loose && s >= TRIED_AT && s < NEAR_AT ? 0.3 + (NEAR_AT - s) : subCost(s), s);
      // מילה שהתמלול פיצל / שתי מילים שאיחד
      for (const [a, b] of [[1, 2], [1, 3], [1, 4], [2, 1], [3, 1], [4, 1], [2, 3], [3, 2]] as const) {
        if (i + a > n || j + b > m) continue;
        const x = join(E, i, a);
        const y = join(H, j, b);
        if (Math.abs(x.length - y.length) > Math.max(2, Math.max(x.length, y.length) * 0.45) && isHeb(x) === isHeb(y)) continue;
        const loose = E.slice(i, i + a).some((u) => u.loose);
        const sim = loose ? Math.max(similarity(x, y), soundSimilarity(x, y) * 0.95) : similarity(x, y);
        if (sim >= (a > 1 && b > 1 ? 0.92 : loose ? 0.7 : 0.86)) relax(i, j, a, b, (1 - sim) * 0.9 + 0.04 * (a + b - 2), sim, true);
      }
      // 25 מול "עשרים וחמש"
      ev[i]!.forEach((x, a) => {
        if (x === null) return;
        hv[j]!.forEach((y, b) => {
          if (y === x && (a || b)) relax(i, j, a + 1, b + 1, 0.03 + 0.01 * (a + b), 0.96, true);
        });
      });
      // טלפון / כוכבית: ספרה אחר ספרה
      if (e.kind === 'num' && e.n.length >= 3) {
        for (let a = 1; a <= 4 && i + a <= n && E[i + a - 1]!.kind === 'num'; a++) {
          const want = join(E, i, a);
          for (let b = 1; b <= 12 && j + b <= m; b++) {
            const got = digitString(H.slice(j, j + b).map((u) => u.n));
            if (got === null || got.length > want.length) break;
            if (got === want) relax(i, j, a, b, 0.05 + 0.01 * b, 0.95, true);
          }
        }
      }
      for (const alt of alts.get(i) ?? []) {
        const want = alt.parts.map((p) => p.n).join('');
        for (let b = 1; b <= alt.parts.length + 2 && j + b <= m; b++) {
          const got = join(H, j, b);
          const sim = Math.max(similarity(want, got), soundSimilarity(want, got) * 0.95);
          if (sim >= TRIED_AT) relax(i, j, alt.a, b, sim >= NEAR_AT ? (1 - sim) * 0.9 + 0.01 : 0.3 + (NEAR_AT - sim), sim, true);
        }
      }
    }
  }
  const out: Op[] = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    const op: Op | null = ops[i * W + j] ?? null;
    if (!op) {
      // מחוץ לפס החיפוש: הכל נחשב חסר / עודף
      if (i > 0) out.push({ a: 1, b: 0, e: --i, h: j, sim: 0, phrase: false });
      else out.push({ a: 0, b: 1, e: i, h: --j, sim: 0, phrase: false });
      continue;
    }
    out.push(op);
    i = op.e;
    j = op.h;
  }
  return out.reverse();
}

const round3 = (x: number) => Math.round(x * 1000) / 1000;

/** מילים שנשמעו, בסדר עולה ובלי זמנים הפוכים */
export function cleanHeard(words: Array<{ text: string; start: number; end?: number; p?: number; speaker?: string; type?: string }>): HeardWord[] {
  const out: HeardWord[] = [];
  let at = 0;
  for (const w of Array.isArray(words) ? words : []) {
    if (!w || (w.type && w.type !== 'word')) continue;
    const text = String(w.text ?? '').trim();
    if (!text || !/[\p{L}\p{N}%₪$€£]/u.test(text)) continue;
    const start = Math.max(0, Number(w.start) || 0, at - 0.05);
    const end = Math.max(start, Number(w.end) || 0);
    at = Math.max(at, start);
    out.push({ text, start, end, ...(typeof w.p === 'number' && Number.isFinite(w.p) ? { p: Math.max(0, Math.min(1, w.p)) } : {}), ...(w.speaker ? { speaker: String(w.speaker) } : {}) });
  }
  return out;
}

export function alignScript(script: ScriptWord[], heard: HeardWord[], opts: AlignOptions = {}): Alignment {
  const E: Unit[] = [];
  const firstUnit: number[] = [];
  script.forEach((w, i) => {
    firstUnit.push(E.length);
    for (const p of w.parts) E.push({ ...p, w: i, light: isLight(p) || (p.kind === 'sym' && OPTIONAL_SYM.has(p.n)), loose: !!opts.loose?.[i] || p.kind === 'hard' });
  });
  const H: Unit[] = [];
  const span: Array<[number, number]> = [];
  heard.forEach((w, i) => {
    const parts = wordParts(w.text);
    const total = parts.reduce((t, p) => t + Math.max(1, p.n.length), 0);
    let at = w.start;
    for (const p of parts) {
      const len = ((w.end - w.start) * Math.max(1, p.n.length)) / total;
      H.push({ ...p, w: i, light: isLight(p), loose: false });
      span.push([at, at + len]);
      at += len;
    }
  });
  const alts = new Map<number, Array<{ a: number; parts: Part[] }>>();
  for (const alt of opts.alts ?? []) {
    const parts = alt.say.split(/\s+/).flatMap((x) => wordParts(x));
    const from = firstUnit[alt.from];
    const until = alt.to + 1 < script.length ? firstUnit[alt.to + 1]! : E.length;
    if (from === undefined || until <= from || !parts.length) continue;
    alts.set(from, [...(alts.get(from) ?? []), { a: until - from, parts }]);
  }
  const ops = alignUnits(E, H, alts);

  // כל חלק של מילה בתסריט: איך נשמע ומתי
  interface Hit {
    status: WordStatus;
    sim: number;
    from: number;
    to: number;
    heard: string;
    p: number | null;
    phrase: boolean;
  }
  const hits: Array<Hit | null> = E.map(() => null);
  const runs: Array<{ after: number; units: number[] }> = [];
  let lastE = -1;
  let open: { after: number; units: number[] } | null = null;
  for (const op of ops) {
    if (op.a === 0) {
      if (!open) runs.push((open = { after: lastE, units: [] }));
      open.units.push(op.h);
      continue;
    }
    open = null;
    if (op.b === 0) {
      lastE = op.e;
      continue;
    }
    const start = span[op.h]![0];
    const end = span[op.h + op.b - 1]![1];
    const text = [...new Set(H.slice(op.h, op.h + op.b).map((u) => u.w))].map((w) => heard[w]!.text).join(' ');
    const ps = H.slice(op.h, op.h + op.b).map((u) => heard[u.w]!.p).filter((p): p is number => p !== undefined);
    const status: WordStatus = op.sim >= SAME_AT ? 'ok' : op.sim >= NEAR_AT ? 'near' : 'wrong';
    const letters = E.slice(op.e, op.e + op.a).map((u) => Math.max(1, u.n.length));
    const total = letters.reduce((t, x) => t + x, 0);
    let at = start;
    for (let k = 0; k < op.a; k++) {
      const len = ((end - start) * letters[k]!) / total;
      hits[op.e + k] = { status, sim: op.sim, from: at, to: at + len, heard: text, p: ps.length ? Math.min(...ps) : null, phrase: op.phrase };
      at += len;
    }
    lastE = op.e + op.a - 1;
  }

  const words: WordResult[] = script.map((w, i) => {
    const from = firstUnit[i]!;
    const until = i + 1 < script.length ? firstUnit[i + 1]! : E.length;
    const units = E.slice(from, until);
    const mine = hits.slice(from, until);
    const got = mine.filter((x): x is Hit => !!x);
    // סימן שאפשר לא לומר (+, &) לא הופך את המילה לחסרה
    const must = units.map((u, k) => ({ u, hit: mine[k] })).filter((x) => !x.u.light || units.every((u) => u.light));
    const missing = must.some((x) => !x.hit);
    const sim = got.length ? Math.min(...got.map((x) => x.sim)) : 0;
    const strict = must.map((x) => x.hit).filter((x): x is Hit => !!x);
    const worst = strict.length ? Math.min(...strict.map((x) => x.sim)) : sim;
    const status: WordStatus = !got.length || (missing && !strict.length) ? 'missing' : missing ? 'wrong' : worst >= SAME_AT ? 'ok' : worst >= NEAR_AT ? 'near' : 'wrong';
    return {
      i,
      status,
      sim: status === 'missing' ? 0 : missing ? Math.min(worst, 0.5) : worst,
      heard: [...new Set(got.map((x) => x.heard))].join(' '),
      start: got.length ? Math.min(...got.map((x) => x.from)) : null,
      end: got.length ? Math.max(...got.map((x) => x.to)) : null,
      p: got.some((x) => x.p !== null) ? Math.min(...got.map((x) => x.p ?? 1)) : null,
      light: units.length > 0 && units.every((u) => u.light),
      loose: !!opts.loose?.[i] || units.some((u) => u.kind === 'hard'),
      phrase: got.some((x) => x.phrase),
    };
  });

  const said = (from: number, k: number) => H.slice(Math.max(0, from), Math.max(0, from + k)).map((u) => u.n).join('');
  const extras: ExtraRun[] = runs.map((r) => {
    const a = r.units[0]!;
    const k = r.units.length;
    const text = said(a, k);
    const next = said(a + k, k);
    const prev = a - k >= 0 ? said(a - k, k) : '';
    const same = (x: string) => !!x && x.length > 1 && similarity(text, x) >= SAME_AT;
    return {
      after: r.after < 0 ? -1 : E[r.after]!.w,
      heard: [...new Set(r.units.map((u) => H[u]!.w))].map((w) => heard[w]!.text).join(' '),
      count: new Set(r.units.map((u) => H[u]!.w)).size,
      start: round3(span[a]![0]),
      end: round3(span[a + k - 1]![1]),
      light: r.units.every((u) => H[u]!.light),
      repeat: same(next) || same(prev),
    };
  });

  let weight = 0;
  let good = 0;
  for (const w of words) {
    const x = w.light ? 0.5 : 1;
    weight += x;
    if (w.status === 'ok' || w.status === 'near') good += x;
    else if (w.status === 'wrong' && w.loose && w.sim >= TRIED_AT) good += x * 0.8;
  }
  return { words, extras, matched: weight ? good / weight : 0 };
}

/* ---------- תזמון ---------- */

export interface TimedScriptWord {
  text: string;
  start: number;
  end: number;
  /** ביטחון התמלול; 0 = המילה לא נשמעה והזמן משוער */
  p?: number;
}

const MIN_WORD = 0.04;

/**
 * זמן לכל מילה בתסריט: מלא, עולה, בלי חפיפות ובתוך אורך הקובץ.
 * מילה שלא נשמעה מקבלת זמן משוער בין שכנותיה (p = 0).
 */
export function timeWords(script: ScriptWord[], words: WordResult[], durationSec: number | null): TimedScriptWord[] {
  const n = script.length;
  if (!n) return [];
  const heardEnd = words.reduce((m, w) => Math.max(m, w.end ?? 0), 0);
  const limit = durationSec && durationSec > 0 ? durationSec : heardEnd + 0.3;
  const start = new Array<number>(n).fill(0);
  const end = new Array<number>(n).fill(0);
  const known = words.map((w) => w.start !== null && w.end !== null);
  words.forEach((w, i) => {
    if (!known[i]) return;
    start[i] = Math.max(0, Math.min(limit, w.start!));
    end[i] = Math.max(start[i]!, Math.min(limit, w.end!));
  });
  // חפיפה קטנה בין מילים: הגבול באמצע. זמן שחוזר אחורה לא מתקבל
  let prev = -1;
  for (let i = 0; i < n; i++) {
    if (!known[i]) continue;
    if (prev >= 0 && start[i]! < end[prev]!) {
      if (start[i]! <= start[prev]!) {
        start[i] = end[prev]!;
        end[i] = Math.max(end[i]!, start[i]!);
      } else {
        const mid = (start[i]! + end[prev]!) / 2;
        end[prev] = mid;
        start[i] = mid;
        end[i] = Math.max(end[i]!, mid);
      }
    }
    prev = i;
  }
  // מילים שלא נשמעו: חלוקה לפי אורך בין השכנות
  for (let i = 0; i < n; ) {
    if (known[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j < n && !known[j]) j++;
    const a = i > 0 ? end[i - 1]! : 0;
    const b = j < n ? start[j]! : Math.max(a, Math.min(limit, a + (j - i) * 0.35));
    const letters = script.slice(i, j).map((w) => Math.max(1, w.text.length));
    const total = letters.reduce((t, x) => t + x, 0);
    let at = a;
    for (let k = i; k < j; k++) {
      const len = ((b - a) * letters[k - i]!) / total;
      start[k] = at;
      end[k] = at + len;
      at += len;
    }
    i = j;
  }
  // אורך מינימלי: קודם מהשקט שאחרי, אחר כך מהשקט שלפני, ורק אז מהמילה השכנה
  for (let i = 0; i < n; i++) {
    let need = MIN_WORD - (end[i]! - start[i]!);
    if (need <= 1e-9) continue;
    const room = (i + 1 < n ? start[i + 1]! : limit) - end[i]!;
    const right = Math.max(0, Math.min(need, room));
    end[i] = end[i]! + right;
    need -= right;
    const back = Math.max(0, Math.min(need, start[i]! - (i ? end[i - 1]! : 0)));
    start[i] = start[i]! - back;
    need -= back;
    if (need > 1e-9 && i && end[i - 1]! - start[i - 1]! > MIN_WORD * 2) {
      end[i - 1] = end[i - 1]! - need;
      start[i] = start[i]! - need;
    }
  }
  return script.map((w, i) => ({
    text: w.text,
    start: round3(start[i]!),
    end: round3(Math.max(start[i]!, end[i]!)),
    ...(known[i] ? (words[i]!.p !== null ? { p: round3(words[i]!.p!) } : {}) : { p: 0 }),
  }));
}
