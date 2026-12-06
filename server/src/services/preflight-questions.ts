/**
 * בנק השאלות המקדימות: 12 שאלות בסיס, וכל אחת יכולה לשאת כמה תשובות (שורה לכל תשובה, המזהה מתחיל במזהה הבסיס).
 * כל שורה יודעת מתי לדלג עליה, מה קורה אם לא עונים ומאיפה זה, ומתי בלי תשובה אסור לצאת להפקה.
 * קובץ טהור: בלי מסד נתונים, בלי רשת ובלי LLM. העובדות מגיעות מ-preflight-facts.ts.
 */
import {
  ASPECT_RATIOS,
  CREDIT_USD,
  TRUST_LABELS,
  TRUST_LEVELS,
  autopilotPolicySchema,
  defaultDueDate,
  hfCostLabel,
  isHebrew,
  type AutopilotPolicy,
  type Brief,
  type DnaDefaults,
  type DnaGenre,
  type PreflightQuestion,
  type PreflightSource,
  type PreflightStage,
  type Project,
} from '@apos/shared';

export const BASE_QUESTIONS = [
  'goal_cta',
  'market_language_captions',
  'length_formats',
  'message_facts',
  'existing_concept',
  'locked_assets',
  'people_casting',
  'style_reference',
  'voice',
  'music',
  'budget_route_deadline',
  'gates_and_client',
] as const;

export interface Option {
  id: string;
  label: string;
}

/** מאיפה ברירת המחדל — מוצג ליד כל שאלה, כדי שניחוש כללי לא ייראה כמו החלטה */
export const FROM = {
  previous: 'כמו בסרטון הקודם של הלקוח',
  studio: 'ברירת המחדל של הסטודיו',
  settings: 'מהגדרות הפרויקט',
  brief: 'לפי האפיון',
  generic: 'ברירת מחדל כללית',
  assume: 'הנחה, אם לא עונים',
} as const;

export interface Default {
  value: string;
  from: string;
}

/** הסרטון האחרון שנמסר לאותו לקוח */
export interface PreviousFilm {
  projectId: string;
  name: string;
  brief: Brief;
  answers: Record<string, string>;
  policy: Partial<AutopilotPolicy>;
  /** כתוביות בעריכה האחרונה שהושלמה */
  captions: 'on' | 'off' | null;
}

export interface Facts {
  project: Project;
  /** מה שנענה כאן. שאלה שנכתבת לאפיון: סימן שנענתה כאן, הערך עצמו באפיון */
  answers: Record<string, string>;
  /** מדיניות שנקבעה כאן במפורש */
  saved: Partial<AutopilotPolicy>;
  /** המדיניות בתוקף */
  policy: AutopilotPolicy;
  /** המדיניות אם לא עונים כאן כלום, ומאיפה כל ערך */
  base: AutopilotPolicy;
  baseFrom: Partial<Record<keyof AutopilotPolicy, string>>;
  studio: DnaDefaults;
  previous: PreviousFilm | null;
  genres: DnaGenre[];
  voices: Option[];
  bannedVoices: string[];
  /** הקול שנבחר ('' = לא נבחר) */
  voiceChosen: string;
  /** יש קריינות מאושרת (גם כזו שהועלתה) */
  voiceTake: boolean;
  script: 'none' | 'draft' | 'approved';
  ownerOnlyShots: number[];
  /** כמה תעלה ההפקה במסלול קרדיטים: צפוי (כולל חזרות) ומינימום (טייק אחד לכל שוט) */
  estimate: { credits: number; min: number };
}

export type AnswerValue = string | number | boolean | string[];
export type Parsed = { ok: true; value: AnswerValue } | { ok: false; error: string };

export interface QuestionDef {
  id: string;
  stage: PreflightStage;
  source: PreflightSource;
  q: string | ((f: Facts) => string);
  why: string;
  format: PreflightQuestion['format'];
  /** בבחירה: האפשרויות. בטקסט, קישור או מספר: הצעות ללחיצה */
  options?: (f: Facts) => Option[];
  /** מותר גם ערך שלא ברשימה */
  free?: boolean;
  max?: number;
  /** נגזר מהפרויקט הזה עצמו, ולכן גובר על הסרטון הקודם */
  own?: (f: Facts) => string;
  /** עובר כברירת מחדל מהסרטון הקודם של הלקוח */
  carry?: boolean | ((f: Facts) => boolean);
  /** ברירת המחדל הכללית */
  default?: (f: Facts) => string;
  required?: (f: Facts, d: Default) => boolean;
  skipIf?: (f: Facts) => boolean;
  field?: keyof Brief;
  /** שאלת אפיון שמוצגת גם כשהשדה כבר מלא */
  always?: boolean;
  policyKey?: keyof AutopilotPolicy;
  /** השורה שנכנסת להחלטות המחייבות של הכותבים והסוכנים */
  decision?: (answer: string, f: { genres: DnaGenre[] }) => string;
  parse?: (raw: string, f: Facts) => Parsed;
  check?: (value: AnswerValue) => string | null;
}

/* ---------- עזרים ---------- */

/** אותו כלל כמו ב-validateBrief */
export const isFilled = (v: unknown): boolean =>
  v === null || v === undefined ? false : typeof v === 'string' ? v.trim().length > 0 : typeof v === 'number' ? v > 0 : Array.isArray(v) ? v.length > 0 : true;

export const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
/** סימני כיווניות נדבקים להעתקות בעברית ושוברים השוואה ומספרים */
const INVISIBLE = new RegExp(
  `[${[[0x200b, 0x200f], [0x202a, 0x202e], [0x2060, 0x2060], [0x2066, 0x2069], [0xfeff, 0xfeff]].map(([a, b]) => `${String.fromCharCode(a)}-${String.fromCharCode(b)}`).join('')}]`,
  'g',
);
const bare = (s: string) => s.replace(INVISIBLE, '').trim();
const same = (a: string, b: string) => oneLine(bare(a)).toLowerCase() === oneLine(bare(b)).toLowerCase();

/** ערך כטקסט קנוני: כך הוא מוצג, נשמר ומושווה */
export const valueText = (v: unknown): string =>
  Array.isArray(v) ? v.map(String).join(',') : v === null || v === undefined ? '' : typeof v === 'string' ? v : String(v);

const opt = (id: string, label = id): Option => ({ id, label });
const find = (options: Option[], raw: string) => options.find((x) => same(x.id, raw)) ?? options.find((x) => same(x.label, raw));

export type GoalKind = 'lead' | 'sale' | 'signup' | 'app' | 'meeting' | 'brand' | '';
/** סוג המטרה מתוך טקסט חופשי. הסדר חשוב: "השארת פרטים" במודעת מכירה היא ליד */
export function goalKind(...texts: string[]): GoalKind {
  const t = texts.join(' ').toLowerCase();
  if (/הורדות|הורד(ת|ה) (של )?ה?אפליקצי|להוריד את ה?אפליקצי|הורידו|\binstalls?\b|\bdownloads?\b/.test(t)) return 'app';
  if (/פגיש|הדגמ|דמו(?![א-ת])|\bdemo\b|\bmeeting\b|book a call/.test(t)) return 'meeting';
  if (/הרשמ|להירשם|הירשמו|ניסיון|נסיון|\btrial\b|sign ?-?up|\bregister/.test(t)) return 'signup';
  if (/לידים|(^|\s)ליד($|[,.:;])|השאר(ת|ו|ה) פרטים|להשאיר פרטים|יצירת קשר|צור קשר|צרו קשר|פני(ות|יה|ה)(?![א-ת])|גיוס|\bleads?\b|\bcontact/.test(t)) return 'lead';
  if (/מכיר(ה|ות|ת)(?![א-ת])|למכור|קני(ה|ית|יה)(?![א-ת])|לקנות|רכיש|הזמנ|הזמינו|חנות|\bsales?\b|\bpurchase|\bbuy\b|\bshop/.test(t)) return 'sale';
  if (/תדמית|מותג|מודעות|השקה|סיפור|\bawareness\b|\bbrand/.test(t)) return 'brand';
  return '';
}

/** "מודעות" בשם או בסוג הסרטון הן פרסומות, לא מודעות למותג, ולכן הסוג מכריע רק בסרט תדמית */
const typeKind = (t: string): GoalKind => (/תדמית|סרט מותג|brand film/i.test(t) ? 'brand' : '');
const kindOf = (f: Facts): GoalKind => goalKind(f.project.brief.goal) || goalKind(f.project.brief.cta) || typeKind(`${f.project.brief.videoType} ${f.project.name}`);
/** אותה מטרה כמו בסרטון הקודם (או שעוד לא ידוע מה המטרה) */
const sameGoal = (f: Facts): boolean => {
  const cur = goalKind(f.project.brief.goal);
  return !cur || cur === goalKind(f.previous?.brief.goal ?? '');
};

export const isIsrael = (market: string) => /ישראל|israel/i.test(market);
const VERTICAL = /reels|tiktok|טיקטוק|shorts|stories|סטורי|רילס/i;
const WIDE = /youtube|יוטיוב|טלוויז|מסכים|אתר|website|\btv\b/i;

const TYPE_WORDS = /סרטון|סרט |מודע|פרסומת|רילס|תדמית|טיזר|השקה|הסבר|אפליקצי|קמפיין|עדות|טסטימוניאל/;
/** סוג הסרטון מתוך שם הפרויקט: "<לקוח> — <סוג הסרטון>" */
export function typeFromName(name: string): string {
  const parts = name.split(/\s[-–—]\s|[–—]/).map((s) => s.trim()).filter(Boolean);
  const last = parts.length > 1 ? parts[parts.length - 1] : '';
  return last.length <= 60 && TYPE_WORDS.test(last) ? last : '';
}

export const LOOKS = [
  'סינמטי ריאליסטי עם אנשים',
  'אפליקציה: קולנוע עם מסכים אמיתיים',
  'מוצר או ביוטי פרימיום',
  'מושן גרפיקס בקוד',
  "פוטג' אמיתי עם טיפוגרפיה",
  'איור או אנימציה',
] as const;

/** מושן בלבד. "קולנוע עם מושן" הוא סרט עם אנשים ושוטים מצולמים, ולא נכנס לכאן */
const onlyMotion = (text: string) =>
  /מושן|motion graphic/i.test(text) && !/סינמ|קולנוע|ריאליסט|אנשים|דמו(ת|יות)|פוטג|צילומ|cinema|realis|live action|people|character/i.test(text);
export const isMotionOnly = (b: Pick<Brief, 'visualStyle' | 'videoType'>) => onlyMotion(`${b.visualStyle} ${b.videoType}`);

/** הלוק לפי מה שכתוב בפרויקט הזה ('' = אין רמז) */
export function lookFor(text: string): string {
  if (onlyMotion(text)) return LOOKS[3];
  if (/פוטג|חומר מצולם|צילומים אמיתיים|footage/i.test(text)) return LOOKS[4];
  if (/איור|אנימציה|מצויר|פיקסאר|illustrat|cartoon/i.test(text)) return LOOKS[5];
  if (/אפליקצי|\bapp\b|\bsaas\b|תוכנה/i.test(text)) return LOOKS[1];
  if (/ביוטי|קוסמטיק|בושם|טיפוח|beauty|cosmetic/i.test(text)) return LOOKS[2];
  return '';
}
const ownText = (f: Facts) => [f.project.name, f.project.brief.videoType, f.project.brief.productOrService].join(' ');

/** סרטון ארוך (תדמית, אפליקציה, סיפור) מול מודעה קצרה */
function isLong(f: Facts): boolean {
  const t = `${f.project.name} ${f.project.brief.videoType} ${f.project.brief.goal}`;
  if (/מודעה|מודעת|ממומנ|ממומן|פרסומת|\bads?\b/i.test(t)) return false;
  return /תדמית|סיפור|סרט מותג|אפליקצי|\bbrand film\b/i.test(t) || kindOf(f) === 'brand';
}

const CTA: Record<'he' | 'en', Record<Exclude<GoalKind, '' | 'brand'>, string>> = {
  he: { lead: 'השאירו פרטים ונחזור אליכם', sale: 'הזמינו עכשיו באתר', signup: 'הירשמו עכשיו', app: 'הורידו את האפליקציה', meeting: 'קבעו פגישה' },
  en: { lead: 'Leave your details and we will get back to you', sale: 'Order now on our website', signup: 'Sign up now', app: 'Download the app', meeting: 'Book a meeting' },
};
export const NO_CTA = 'בלי קריאה לפעולה בקול, רק לוגו בכרטיס הסיום';

const language = (f: Facts) => f.project.brief.language.trim() || defaultOf(BY_ID.get('market_language_captions.language')!, f).value;
const market = (f: Facts) => f.project.brief.targetMarket.trim() || defaultOf(BY_ID.get('market_language_captions.market')!, f).value;

function ctaDefault(f: Facts): string {
  const k = kindOf(f);
  if (k === 'brand') return NO_CTA;
  const lang = language(f);
  if (lang && !isHebrew(lang)) return /english|אנגלית|^en\b/i.test(lang) ? CTA.en[k || 'lead'] : '';
  return CTA.he[k || 'lead'];
}

const PLATFORMS = ['Instagram Reels', 'TikTok', 'YouTube', 'YouTube Shorts', 'Facebook', 'LinkedIn', 'אתר', 'טלוויזיה / מסכים'];
const ASPECT_LABELS: Record<string, string> = { '9:16': '9:16 אנכי', '16:9': '16:9 אופקי', '1:1': '1:1 ריבוע', '4:5': '4:5 לפיד', '4:3': '4:3', '21:9': '21:9 רחב' };

/** היחס שמתאים לפלטפורמות ('' = אין הכרעה) */
export function aspectFromPlatforms(platforms: string[]): string {
  const t = platforms.join(' | ');
  if (!t.trim()) return '';
  if (VERTICAL.test(t)) return '9:16';
  return platforms.every((p) => WIDE.test(p)) ? '16:9' : '';
}

/** פלטפורמה ויחס שלא מסתדרים (למשל טיקטוק ב-16:9) — טקסט לאזהרה, או '' */
export function formatConflict(platforms: string[], aspect: string): string {
  if (!aspect || !platforms.length) return '';
  const vertical = platforms.filter((p) => VERTICAL.test(p));
  if (vertical.length && (aspect === '16:9' || aspect === '21:9' || aspect === '4:3')) return `${vertical.join(', ')} ביחס ${aspect}`;
  const wide = platforms.filter((p) => WIDE.test(p) && !VERTICAL.test(p));
  return wide.length === platforms.length && aspect === '9:16' ? `${wide.join(', ')} ביחס 9:16` : '';
}

/** הסוג שהמערכת מזהה לפי מילות המפתח של הסטודיו ('' = לא זוהה) */
export function genreFromBrief(genres: DnaGenre[], p: Pick<Project, 'name' | 'brief'>): string {
  const b = p.brief;
  const text = [p.name, b.videoType, b.goal, b.visualStyle, b.productOrService, b.notes, b.inspirations].join(' \n ').toLowerCase();
  let best = '';
  let hits = 0;
  for (const g of genres) {
    const n = g.keywords.filter((k) => text.includes(k.toLowerCase())).length;
    if (n > hits) [best, hits] = [g.id, n];
  }
  return best;
}

/** שמות באותיות לטיניות שהקריין יצטרך להגות (מותג, מוצר) */
export function latinNames(p: Pick<Project, 'name' | 'clientName' | 'brief'>): string[] {
  const text = `${p.clientName} ${p.name} ${p.brief.productOrService.slice(0, 200)}`;
  const out = new Map<string, string>();
  for (const m of text.match(/[A-Za-z][A-Za-z0-9+&.']{1,}(?:\s[A-Z][A-Za-z0-9+&.']+)*/g) ?? []) {
    const w = m.replace(/[.']+$/, '');
    if (w.length >= 2 && !/^(ai|ads?|app|saas|crm|b2b|b2c|v\d|https?|www)$/i.test(w)) out.set(w.toLowerCase(), w);
  }
  return [...out.values()].slice(0, 4);
}

export const CAP_STEPS = [375, 750, 1125] as const;
/** התקרה הקטנה ביותר שמכסה את ההערכה */
export function recommendedCap(expected: number): number {
  return CAP_STEPS.find((c) => c >= expected) ?? Math.ceil(expected / 125) * 125;
}
const capLabel = (c: number) => `${c.toLocaleString('en-US')} קרדיטים ($${Math.round(c * CREDIT_USD)})`;

/* ---------- פענוח תשובה ---------- */

const ok = (value: AnswerValue): Parsed => ({ ok: true, value });
const bad = (error: string): Parsed => ({ ok: false, error });
const TRUE = /^(true|1|yes|on|כן|יש)$/i;
const FALSE = /^(false|0|no|off|לא|אין|בלי)$/i;

function splitMulti(raw: string, options: Option[]): string[] {
  const t = bare(raw);
  if (t.startsWith('[')) {
    try {
      const a = JSON.parse(t) as unknown;
      if (Array.isArray(a)) return a.map((x) => String(x).trim()).filter(Boolean);
    } catch {
      /* לא JSON: ממשיכים כטקסט */
    }
  }
  return find(options, t) ? [t] : t.split(/[,;|\n]+/).map((x) => x.trim()).filter(Boolean);
}

/** מספר אחד בלבד: "30 שניות" כן, "20 עד 30" או "1:30" לא — טווח הוא לא החלטה */
export function oneNumber(raw: string): number | null {
  const t = bare(raw).replace(/(\d),(?=\d{3}(\D|$))/g, '$1');
  if (/[-−]\s*\d/.test(t)) return null;
  const m = t.match(/\d+(?:\.\d+)?/g);
  return m?.length === 1 ? Number(m[0]) : null;
}

/** תקרה בקרדיטים: "1,125", "750 קרדיטים", "750 קרדיטים ($30)", "$30" */
export function parseCredits(raw: string): number | null {
  const t = bare(raw);
  const both = /^([\d,.]+)\s*קרדיט\S*\s*\(\s*\$?\s*([\d,.]+)\s*\$?\s*\)/.exec(t);
  if (both) {
    const c = oneNumber(both[1]);
    const usd = oneNumber(both[2]);
    return c !== null && usd !== null && Math.abs(c * CREDIT_USD - usd) < 1 ? c : null;
  }
  const n = oneNumber(t);
  if (n === null) return null;
  return /\$|דולר|usd/i.test(t) ? Math.round(n / CREDIT_USD) : n;
}

/** YYYY-MM-DD או DD.MM.YYYY / DD/MM/YYYY, תאריך אמיתי */
export function parseDate(raw: string): string | null {
  const t = bare(raw);
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:T.*)?$/.exec(t);
  const he = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/.exec(t);
  const [y, m, d] = iso ? [iso[1], iso[2], iso[3]] : he ? [he[3], he[2], he[1]] : ['', '', ''];
  if (!y) return null;
  const date = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  const back = date.toISOString().slice(0, 10);
  const want = `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
  return back === want && Number(y) >= 2020 && Number(y) <= 2100 ? want : null;
}

/** תשובה גולמית לערך תקין של השאלה, או הסבר קצר מה לא תקין */
export function parseAnswer(def: QuestionDef, raw: string, f: Facts): Parsed {
  const out = def.parse ? def.parse(raw, f) : parseByFormat(def, raw, f);
  if (!out.ok) return out;
  const err = def.check?.(out.value);
  if (err) return bad(err);
  if (def.policyKey) {
    const p = autopilotPolicySchema.shape[def.policyKey].safeParse(out.value);
    if (!p.success) return bad('ערך לא תקין');
    return ok(p.data as AnswerValue);
  }
  return out;
}

function parseByFormat(def: QuestionDef, raw: string, f: Facts): Parsed {
  const t = bare(raw);
  const options = def.options?.(f) ?? [];
  switch (def.format) {
    case 'choice': {
      const o = find(options, t);
      if (o) return ok(o.id);
      return def.free && t.length <= (def.max ?? 200) ? ok(t) : bad('בוחרים אחת מהאפשרויות');
    }
    case 'multi': {
      const ids: string[] = [];
      for (const part of splitMulti(raw, options)) {
        const id = find(options, part)?.id ?? (def.free && part.length <= 60 ? part : null);
        if (id === null) return bad(`"${part.slice(0, 40)}" לא ברשימה`);
        if (!ids.includes(id)) ids.push(id);
      }
      // סדר קבוע: אותה בחירה בסדר לחיצות אחר היא לא שינוי
      const at = (id: string) => (options.findIndex((o) => o.id === id) + 1 || 999);
      return ok(ids.sort((a, b) => at(a) - at(b)));
    }
    case 'number': {
      const o = find(options, t);
      const n = oneNumber(o ? o.id : t);
      return n === null ? bad('כותבים מספר אחד') : ok(n);
    }
    case 'bool':
      return TRUE.test(t) ? ok(true) : FALSE.test(t) ? ok(false) : bad('כן או לא');
    case 'voice': {
      const id = find(options, t)?.id ?? t;
      if (!/^[\w-]{2,80}$/.test(id)) return bad('מזהה קול לא תקין');
      return f.bannedVoices.includes(id) ? bad('הקול הזה ברשימת הקולות הפסולים') : ok(id);
    }
    default: {
      const max = def.max ?? 2000;
      return t.length > max ? bad(`עד ${max} תווים`) : ok(t);
    }
  }
}

/* ---------- ברירת מחדל ---------- */

const none: Default = { value: '', from: '' };

/** התשובה של הסרטון הקודם לשאלה הזאת, אם מותר להעביר אותה */
function previousValue(def: QuestionDef, f: Facts): string {
  if (!f.previous || !def.carry || (typeof def.carry === 'function' && !def.carry(f))) return '';
  if (!def.field) return f.previous.answers[def.id] ?? '';
  const v = f.previous.brief[def.field];
  return isFilled(v) ? valueText(v) : '';
}

/** הסדר קבוע: הפרויקט עצמו ← הסרטון הקודם של הלקוח ← הסטודיו ← כללי */
export function defaultOf(def: QuestionDef, f: Facts): Default {
  if (def.policyKey) {
    const v = f.base[def.policyKey];
    const text = def.policyKey === 'capCredits' && !v ? '' : valueText(v);
    if (text) return { value: text, from: f.baseFrom[def.policyKey] ?? FROM.generic };
    const g = def.default?.(f) ?? '';
    return g ? { value: g, from: FROM.generic } : none;
  }
  // מה שכבר כתוב באפיון (למשל תאריך שהמערכת מילאה לבד) הוא ברירת המחדל עד שמאשרים
  if (def.field && def.always && isFilled(f.project.brief[def.field])) {
    return { value: valueText(f.project.brief[def.field]), from: f.project.brief.aiFilled.includes(def.field) ? FROM.generic : FROM.brief };
  }
  const own = def.own?.(f) ?? '';
  if (own) return { value: own, from: FROM.brief };
  for (const [raw, from] of [[previousValue(def, f), FROM.previous], [f.studio.answers[def.id] ?? '', FROM.studio]] as const) {
    if (!raw.trim()) continue;
    const p = parseAnswer(def, raw, f);
    if (p.ok && valueText(p.value)) return { value: valueText(p.value), from };
  }
  const g = def.default?.(f) ?? '';
  return g ? { value: g, from: FROM.generic } : none;
}

/** ברירת מחדל שהיא החלטה קודמת אמיתית (של הלקוח או של הסטודיו), ולא תיאור כללי */
export const isInherited = (d: Default) => !!d.value && (d.from === FROM.previous || d.from === FROM.studio);

/* ---------- מה נענה, ומה מוצג ---------- */

export function answerOf(def: QuestionDef, f: Facts): string {
  if (def.policyKey === 'voiceId') return f.voiceChosen;
  if (def.policyKey) {
    const v = f.saved[def.policyKey];
    return v === undefined || (def.policyKey === 'capCredits' && !v) ? '' : valueText(v);
  }
  if (!def.field) return f.answers[def.id] ?? '';
  const v = f.project.brief[def.field];
  if (typeof v === 'boolean') return f.answers[def.id] || !v ? String(v) : '';
  if (!isFilled(v)) return '';
  return f.answers[def.id] || !f.project.brief.aiFilled.includes(def.field) ? valueText(v) : '';
}

/** שדה אפיון מלא לא נשאל שוב, אלא אם נענה כאן (ואז הוא נשאר כדי שאפשר יהיה לשנות) */
export function isShown(def: QuestionDef, f: Facts): boolean {
  if (f.answers[def.id] && def.field) return !def.skipIf?.(f);
  if (def.skipIf?.(f)) return false;
  return !(def.field && !def.always && isFilled(f.project.brief[def.field]));
}

export function toQuestion(def: QuestionDef, f: Facts): PreflightQuestion {
  const d = defaultOf(def, f);
  const answer = answerOf(def, f);
  const options = [...(def.options?.(f) ?? [])];
  // תשובה חופשית מוצגת גם כשהיא לא ברשימה הקבועה
  if (def.format === 'choice' || def.format === 'multi' || def.format === 'voice') {
    for (const id of def.format === 'multi' ? answer.split(',') : [answer]) if (id && !options.some((o) => o.id === id)) options.push(opt(id));
  }
  return {
    id: def.id,
    stage: def.stage,
    q: typeof def.q === 'function' ? def.q(f) : def.q,
    why: def.why,
    format: def.format,
    options,
    default: d.value,
    defaultFrom: d.from,
    answer,
    required: !!def.required?.(f, d),
    source: def.source,
    ...(def.field ? { field: def.field } : {}),
    ...(def.policyKey ? { policyKey: def.policyKey } : {}),
  };
}

/* ---------- הבנק ---------- */

const CONCEPTS: Array<Option & { en: string }> = [
  { id: 'none', label: 'אין. 3 כיוונים והמלצה', en: 'No existing script or concept: propose new directions.' },
  { id: 'exact', label: 'יש תסריט, מילה במילה', en: 'There is an existing script: use it word for word, do not rewrite it.' },
  { id: 'base', label: 'יש תסריט או מבנה, בסיס לשיפור', en: 'There is an existing script or structure (see the creative direction): keep its idea and order, improve the writing.' },
  { id: 'clone', label: 'יש מודעה מוכחת לשכפול 1:1', en: 'Clone the proven ad in the creative direction 1:1 (hook, structure, pacing); only the product, brand and claims change.' },
  { id: 'idea', label: 'יש רעיון', en: "Build on the owner's idea (see the creative direction)." },
];
const WITH_TEXT = ['base', 'clone', 'idea'];

const ASSETS: Array<Option & { en: string }> = [
  { id: 'character', label: 'דמות או קמע קיימים', en: 'an existing character or mascot' },
  { id: 'people', label: 'אנשים אמיתיים מתמונות', en: 'real people from photos' },
  { id: 'product', label: 'מוצר פיזי', en: 'the physical product' },
  { id: 'brand', label: 'לוגו וספר מותג', en: 'logo and brand book' },
  { id: 'screens', label: 'מסכי אפליקציה או אתר אמיתיים', en: 'real app or website screens' },
  { id: 'footage', label: 'חומר מצולם', en: 'filmed footage' },
  { id: 'none', label: 'אין, הכול נוצר', en: 'nothing, everything is generated' },
];

const CASTING: Array<Option & { en: string }> = [
  { id: 'existing', label: 'דמות קיימת של הלקוח', en: "the client's existing character" },
  { id: 'new1', label: 'ליהוק חדש: דמות אחת', en: 'new casting, 1 character' },
  { id: 'new2', label: 'ליהוק חדש: 2 או 3 דמויות', en: 'new casting, 2 or 3 characters' },
  { id: 'real', label: 'אנשים אמיתיים מתמונות', en: 'real people from photos' },
  { id: 'none', label: 'בלי אנשים', en: 'no people' },
  { id: 'talk', label: 'בנוסף: דיבור למצלמה', en: 'someone talks to the camera' },
  { id: 'emotion', label: 'בנוסף: רגע רגשי חזק', en: 'one strong emotional moment' },
];

const inEnglish = (list: Array<Option & { en: string }>, answer: string) =>
  answer
    .split(',')
    .map((id) => list.find((x) => x.id === id)?.en ?? id)
    .join('; ');
const alone = (what: string) => (v: AnswerValue) => (Array.isArray(v) && v.includes('none') && v.length > 1 ? `"${what}" לא מסתדר עם בחירות נוספות` : null);
const strip = (list: Array<Option & { en: string }>): Option[] => list.map(({ id, label }) => ({ id, label }));
const casting = (f: Facts) => (f.answers['people_casting'] ?? '').split(',');
/** אין אנשים בסרטון, לפי תשובה מפורשת או סוג הסרטון */
export const noPeople = (f: Pick<Facts, 'answers' | 'project'>) => (f.answers['people_casting'] ?? '').split(',').includes('none') || isMotionOnly(f.project.brief);

const GOALS = ['לידים: השארת פרטים', 'מכירה באתר', 'הרשמה או ניסיון', 'הורדת אפליקציה', 'קביעת פגישה או הדגמה', 'מודעות ותדמית'];
const TYPES = ['מודעה ממומנת', 'סרטון תדמית', 'סרטון מוצר', 'סרטון אפליקציה', 'סרטון הסבר', 'רילס'];
const TONES = ['חם ואנושי', 'ישיר ובטוח', 'אנרגטי', 'יוקרתי ושקט', 'קליל עם הומור', 'רציני ואמין'];
const suggest = (list: readonly string[]) => list.map((x) => opt(x));
const noDefault = (d: Default) => !d.value;

export const QUESTIONS: QuestionDef[] = [
  /* ---------- מה חסר באפיון ---------- */
  {
    id: 'goal_cta.goal',
    stage: 'brief',
    source: 'brief',
    field: 'goal',
    format: 'text',
    q: 'מה הסרטון צריך להשיג?',
    why: 'המטרה קובעת את האורך, את המבנה ואת הקריאה לפעולה',
    options: () => suggest(GOALS),
    required: (_f, d) => noDefault(d),
  },
  {
    id: 'message_facts.product',
    stage: 'brief',
    source: 'brief',
    field: 'productOrService',
    format: 'text',
    q: 'מה המוצר או השירות, ומה מבדל אותו?',
    why: 'בלי זה התסריט כללי ויכול להתאים לכל מתחרה',
    options: (f) => suggest([f.previous?.brief.productOrService ?? ''].filter(Boolean)),
    required: (_f, d) => noDefault(d),
  },
  {
    id: 'message_facts.audience',
    stage: 'brief',
    source: 'brief',
    field: 'targetAudience',
    format: 'text',
    q: 'מי הקהל, ומה הכאב שלו?',
    why: 'הליהוק, השפה והרגע הפותח נקבעים לפי הקהל',
    options: (f) => suggest([f.previous?.brief.targetAudience ?? ''].filter(Boolean)),
    required: (_f, d) => noDefault(d),
  },
  {
    id: 'message_facts.message',
    stage: 'brief',
    source: 'brief',
    field: 'keyMessage',
    format: 'text',
    q: 'אם הצופה זוכר משפט אחד, מה הוא?',
    why: 'כל סצנה נבדקת מול המשפט הזה',
    required: (_f, d) => noDefault(d),
  },
  {
    id: 'goal_cta',
    stage: 'brief',
    source: 'brief',
    field: 'cta',
    format: 'text',
    q: 'מה הצופה צריך לעשות בסוף, ובאיזה נוסח מדויק?',
    why: 'בלי נוסח סגור נכתב סוף מומצא, והתיקון חוזר גם בקריינות וגם בכרטיס הסיום',
    options: () => suggest([...Object.values(CTA.he), NO_CTA]),
    max: 300,
    carry: sameGoal,
    default: ctaDefault,
  },
  {
    id: 'message_facts',
    stage: 'brief',
    source: 'brief',
    field: 'constraints',
    format: 'text',
    q: 'אילו עובדות, מספרים ומחירים מותר לומר, מה אסור, ויש שורה משפטית חובה?',
    why: 'טענה שגויה שמתגלה אחרי הקריינות מחייבת תסריט, קול ועריכה מחדש',
    carry: true,
    default: () => 'רק עובדות שמופיעות באתר או באפיון, בלי מחיר, אחוז או הבטחה שלא כתובים שם',
  },
  {
    id: 'message_facts.site',
    stage: 'brief',
    source: 'brief',
    field: 'website',
    format: 'link',
    q: 'מה האתר של הלקוח?',
    why: 'משם מגיעות העובדות, הלוגו, הצבעים והשפה של המותג',
    carry: true,
    default: () => 'בלי אתר: רק מה שכתוב באפיון ובקבצים',
  },
  {
    id: 'market_language_captions.market',
    stage: 'brief',
    source: 'brief',
    field: 'targetMarket',
    format: 'choice',
    free: true,
    q: 'לאיזה שוק הסרטון?',
    why: 'קובע שפה, ליהוק, תרבות ורגולציה',
    options: () => suggest(['ישראל', 'ארה"ב', 'אירופה', 'עולמי']),
    carry: true,
    default: () => 'ישראל',
    required: (_f, d) => noDefault(d),
  },
  {
    id: 'market_language_captions.language',
    stage: 'brief',
    source: 'brief',
    field: 'language',
    format: 'choice',
    free: true,
    q: 'באיזו שפה הקריינות והטקסט על המסך?',
    why: 'שפה שהתחלפה אחרי התסריט מחייבת לכתוב ולהקליט מחדש',
    options: () => suggest(['עברית', 'English']),
    own: (f) => (f.project.brief.targetMarket.trim() && isIsrael(f.project.brief.targetMarket) ? 'עברית' : ''),
    carry: (f) => !f.project.brief.targetMarket.trim() || same(f.project.brief.targetMarket, f.previous?.brief.targetMarket ?? ''),
    default: (f) => (isIsrael(market(f)) ? 'עברית' : ''),
    required: (_f, d) => noDefault(d),
  },
  {
    id: 'length_formats',
    stage: 'brief',
    source: 'brief',
    field: 'durationSec',
    format: 'number',
    q: 'כמה שניות?',
    why: 'אורך שמשתנה אחרי התסריט גורר כתיבה מחדש',
    options: () => [15, 20, 30, 45, 60].map((n) => opt(String(n), `${n} שניות`)),
    carry: sameGoal,
    default: (f) => (isLong(f) ? '45' : '20'),
    required: (_f, d) => noDefault(d),
    parse: (raw) => {
      const n = oneNumber(raw);
      return n !== null && n >= 3 && n <= 600 ? ok(Math.round(n)) : bad('אורך בשניות, מספר אחד בין 3 ל-600');
    },
  },
  {
    id: 'length_formats.platforms',
    stage: 'brief',
    source: 'brief',
    field: 'platforms',
    format: 'multi',
    free: true,
    q: 'איפה הסרטון יעלה?',
    why: 'קובע יחס תמונה, אזור בטוח לטקסט וקצב',
    options: () => suggest(PLATFORMS),
    own: (f) => (['16:9', '21:9', '4:3'].includes(f.project.brief.aspectRatio) ? 'YouTube,אתר' : ''),
    carry: (f) => !f.project.brief.aspectRatio || f.project.brief.aspectRatio === f.previous?.brief.aspectRatio,
    default: () => 'Instagram Reels,Facebook',
    required: (_f, d) => noDefault(d),
  },
  {
    id: 'length_formats.aspect',
    stage: 'brief',
    source: 'brief',
    field: 'aspectRatio',
    format: 'choice',
    q: 'באיזה יחס תמונה המאסטר?',
    why: 'יחס שמתגלה אחרי התמונות גורר הרצה מחדש',
    options: () => ASPECT_RATIOS.map((a) => opt(a, ASPECT_LABELS[a] ?? a)),
    own: (f) => aspectFromPlatforms(f.project.brief.platforms),
    carry: true,
    default: () => '9:16',
    required: (_f, d) => noDefault(d),
  },
  {
    id: 'style_reference.type',
    stage: 'brief',
    source: 'brief',
    field: 'videoType',
    format: 'choice',
    free: true,
    q: 'איזה סרטון זה?',
    why: 'קובע את האורך, את הקצב ואת הכללים שחלים',
    options: () => suggest(TYPES),
    own: (f) => typeFromName(f.project.name),
    carry: sameGoal,
    default: (f) => ({ lead: TYPES[0], sale: TYPES[0], signup: TYPES[0], meeting: TYPES[0], app: TYPES[3], brand: TYPES[1], '': 'פרסומת' })[kindOf(f)],
    required: (_f, d) => noDefault(d),
  },
  {
    id: 'style_reference.look',
    stage: 'brief',
    source: 'brief',
    field: 'visualStyle',
    format: 'choice',
    free: true,
    max: 400,
    q: 'איזה סגנון ויזואלי?',
    why: 'קובע מודל, אור ותנועת מצלמה לכל השוטים',
    options: () => suggest(LOOKS),
    own: (f) => lookFor(ownText(f)),
    carry: sameGoal,
    default: () => LOOKS[0],
    required: (_f, d) => noDefault(d),
  },
  {
    id: 'style_reference.tone',
    stage: 'brief',
    source: 'brief',
    field: 'tone',
    format: 'choice',
    free: true,
    q: 'איזה טון?',
    why: 'הכתיבה והקול נבחרים לפי הטון',
    options: () => suggest(TONES),
    carry: sameGoal,
    default: (f) => (kindOf(f) === 'brand' ? TONES[0] : TONES[1]),
    skipIf: (f) => !f.project.brief.voiceoverNeeded,
    required: (_f, d) => noDefault(d),
  },
  {
    id: 'budget_route_deadline.due',
    stage: 'brief',
    source: 'brief',
    field: 'dueDate',
    always: true,
    format: 'text',
    q: 'עד מתי צריך את הסרטון?',
    why: 'קובע אם מסלול איטי מספיק',
    default: (f) => defaultDueDate(f.project.createdAt),
    skipIf: (f) => isFilled(f.project.brief.dueDate) && !f.project.brief.aiFilled.includes('dueDate') && !f.answers['budget_route_deadline.due'],
    parse: (raw) => {
      const d = parseDate(raw);
      return d ? ok(d) : bad('תאריך בפורמט 31.12.2026');
    },
  },

  /* ---------- איך להפיק ---------- */
  {
    id: 'budget_route_deadline',
    stage: 'production',
    source: 'policy',
    policyKey: 'route',
    format: 'choice',
    q: 'איך לייצר את התמונות וההנפשות?',
    why: 'קרדיטים מהירים ועולים כסף. אנלימיטד חינם, איטי ודורש Chrome פתוח',
    options: (f) => [
      opt('unlimited', 'אנלימיטד: חינם ואיטי, דורש Chrome פתוח ומחובר'),
      opt('credits', f.estimate.credits > 0 ? `קרדיטים: מהיר, בערך ${hfCostLabel(Math.round(f.estimate.credits))}` : 'קרדיטים: מהיר, רק עד התקרה'),
    ],
  },
  {
    id: 'budget_route_deadline.cap',
    stage: 'production',
    source: 'policy',
    policyKey: 'capCredits',
    format: 'number',
    q: 'עד כמה קרדיטים מותר להוציא על הסרטון בלי לשאול?',
    why: 'בלי תקרה לא יוצא אף קרדיט. ברירת המחדל היא תקרה לפי סוג הסרטון. מעבר לתקרה המערכת עוצרת ושואלת',
    options: (f) => {
      const best = recommendedCap(f.estimate.credits);
      return [...new Set([...CAP_STEPS, best])].sort((a, b) => a - b).map((c) => opt(String(c), c === best && f.estimate.credits > 0 ? `${capLabel(c)}, מכסה את ההערכה` : capLabel(c)));
    },
    skipIf: (f) => f.policy.route !== 'credits',
    required: (f) => f.policy.capCredits <= 0,
    parse: (raw, f) => {
      const o = find(BY_ID.get('budget_route_deadline.cap')!.options!(f), raw);
      const n = o ? Number(o.id) : parseCredits(raw);
      return n === null || n > 20_000 ? bad('סכום אחד: קרדיטים (750) או דולרים ($30)') : ok(n);
    },
  },
  {
    id: 'budget_route_deadline.models',
    stage: 'production',
    source: 'policy',
    policyKey: 'ownerOnlyModels',
    format: 'choice',
    q: (f) => (f.ownerOnlyShots.length ? `שוטים ${f.ownerOnlyShots.slice(0, 8).join(', ')} תוכננו ל-Seedance, שרק אתה מריץ. מה עושים?` : 'שוט שתוכנן ל-Seedance, שרק אתה מריץ. מה עושים?'),
    why: 'המערכת לא מריצה את המודלים האלה בלי אישור מפורש להפקה הזאת',
    options: () => [opt('ask', 'עוצרים ושואלים אותי'), opt('replace', 'מחליפים במודל ברירת המחדל'), opt('allow', 'מותר להריץ בהפקה הזאת, בתוך התקרה')],
    skipIf: (f) => f.policy.route !== 'credits' && !f.ownerOnlyShots.length,
  },
  {
    id: 'gates_and_client',
    stage: 'production',
    source: 'policy',
    policyKey: 'trust',
    format: 'choice',
    q: 'באילו תחנות לעצור ולהראות לך?',
    why: 'כל תחנה מחכה לך. פחות תחנות, פחות עצירות באמצע',
    options: () => TRUST_LEVELS.map((t) => opt(String(t), `${TRUST_LABELS[t].label}: ${TRUST_LABELS[t].what}`)),
    parse: (raw, f) => {
      const o = find(BY_ID.get('gates_and_client')!.options!(f), raw) ?? TRUST_LEVELS.filter((t) => same(TRUST_LABELS[t].label, raw)).map((t) => opt(String(t)))[0];
      return o ? ok(Number(o.id)) : bad('בוחרים אחת מהאפשרויות');
    },
  },
  {
    id: 'gates_and_client.client',
    stage: 'production',
    source: 'policy',
    policyKey: 'clientApproval',
    format: 'choice',
    q: 'לחכות שהלקוח יאשר את התסריט?',
    why: 'שינוי של הלקוח אחרי הקריינות יקר. השליחה אליו תמיד נשארת שלך',
    options: () => [opt('wait', 'כן, מחכים לאישור שלו'), opt('skip', 'לא, האישור שלך מספיק')],
  },
  {
    id: 'gates_and_client.approver',
    stage: 'production',
    source: 'policy',
    policyKey: 'approver',
    format: 'text',
    max: 120,
    q: 'מי מאשר אצל הלקוח?',
    why: 'כדי שיהיה ברור למי מחכים. שום דבר לא נשלח',
    default: () => 'לא צוין. מחכים לך בלבד',
    skipIf: (f) => f.policy.clientApproval !== 'wait' || (!!f.base.approver && !f.saved.approver),
  },

  /* ---------- רעיון וטון ---------- */
  {
    id: 'genre',
    stage: 'creative',
    source: 'dna',
    format: 'choice',
    q: 'איזה סוג סרטון לפי הסטודיו?',
    why: 'קובע אילו כללים ואיזה סטנדרט חלים על הסרטון',
    options: (f) => f.genres.map((g) => opt(g.id, g.label)),
    own: (f) => genreFromBrief(f.genres, f.project),
    default: () => 'לא זוהה: חלים רק הכללים הכלליים',
    skipIf: (f) => !f.genres.length,
    decision: (a, f) => `Genre: ${f.genres.find((g) => g.id === a)?.label ?? a}`,
  },
  {
    id: 'existing_concept',
    stage: 'creative',
    source: 'dna',
    format: 'choice',
    q: 'יש כבר תסריט, מבנה, קונספט או מודעה מוכחת לעקוב אחריה?',
    why: 'קונספט שמגיע אחרי שכבר נכתב תסריט מוחק את כל הסבבים שלפניו',
    options: () => strip(CONCEPTS),
    default: () => 'none',
    skipIf: (f) => f.script === 'approved' || (isFilled(f.project.brief.concept) && !f.answers['existing_concept']),
    decision: (a) => CONCEPTS.find((c) => c.id === a)?.en ?? `Existing concept: ${a}`,
  },
  {
    id: 'existing_concept.text',
    stage: 'creative',
    source: 'brief',
    field: 'concept',
    format: 'text',
    max: 8000,
    q: (f) => ({ base: 'להדביק כאן את התסריט או את המבנה', clone: 'קישור למודעה, ומה בדיוק לשכפל', idea: 'מה הרעיון?' })[f.answers['existing_concept'] ?? ''] ?? 'התוכן',
    why: 'התסריט נבנה סביב מה שכתוב כאן',
    skipIf: (f) => !WITH_TEXT.includes(f.answers['existing_concept'] ?? ''),
    required: (f) => !isFilled(f.project.brief.concept),
  },
  {
    id: 'style_reference',
    stage: 'creative',
    source: 'brief',
    field: 'inspirations',
    format: 'link',
    q: 'קישור אחד שמראה את הרמה והסגנון שרוצים',
    why: 'רפרנס אחד קובע מראש מודל, קצב, אור ותנועת מצלמה',
    carry: sameGoal,
    default: () => 'בלי רפרנס: לפי הסטנדרט של סוג הסרטון',
  },
  {
    id: 'style_reference.must',
    stage: 'creative',
    source: 'dna',
    format: 'text',
    max: 300,
    q: 'יש רגע אחד שחייב להיות בסרטון?',
    why: 'רגע כזה נכנס לתסריט מההתחלה ולא נדחף אחר כך',
    default: () => 'אין. הרגע נבחר עם הרעיון',
    decision: (a) => `Must-have moment: ${a}`,
  },
  {
    id: 'style_reference.never',
    stage: 'creative',
    source: 'dna',
    format: 'text',
    max: 300,
    q: 'דבר אחד שאסור שיקרה?',
    why: 'מה שאסור נבדק בכל שלב',
    carry: true,
    default: () => 'סצנת AI גנרית, רעידת מצלמה, סלואו מושן, שוט שחוזר פעמיים',
    decision: (a) => `Must never happen: ${a}`,
  },

  /* ---------- קריינות ---------- */
  {
    id: 'voice.needed',
    stage: 'voice',
    source: 'brief',
    field: 'voiceoverNeeded',
    always: true,
    format: 'bool',
    q: 'יש קריינות?',
    why: 'בלי קריינות הסיפור עובר לטקסט על המסך, והתסריט נכתב אחרת',
    options: () => [opt('true', 'יש קריינות'), opt('false', 'בלי קריינות')],
    skipIf: (f) => f.voiceTake,
  },
  {
    id: 'voice',
    stage: 'voice',
    source: 'policy',
    policyKey: 'voiceId',
    format: 'voice',
    q: 'איזה קול מקריין?',
    why: 'אין ברירת מחדל לקול. קול שלא בחרת גורר סבבי הקלטה מחדש',
    options: (f) => f.voices,
    default: () => '',
    skipIf: (f) => !f.project.brief.voiceoverNeeded || (f.voiceTake && !f.voiceChosen),
    required: () => true,
  },
  {
    id: 'voice.notes',
    stage: 'voice',
    source: 'brief',
    field: 'voiceNotes',
    format: 'text',
    max: 400,
    q: 'איך הקול צריך להישמע?',
    why: 'מין, גיל וטון מכוונים את הטייק הראשון',
    carry: true,
    default: () => 'טבעי ובטוח, בקצב דיבור רגיל',
    skipIf: (f) => !f.project.brief.voiceoverNeeded || f.voiceTake,
  },
  {
    id: 'voice.pronounce',
    stage: 'voice',
    source: 'dna',
    format: 'text',
    max: 300,
    q: (f) => `איך הוגים בקריינות את ${latinNames(f.project).join(', ')}?`,
    why: 'שם מותג שנהגה לא נכון פוסל את הטייק',
    carry: true,
    default: () => 'הגייה אנגלית רגילה, ונבדק בהאזנה',
    skipIf: (f) => !f.project.brief.voiceoverNeeded || f.voiceTake || !isHebrew(language(f)) || !latinNames(f.project).length,
    decision: (a) => `Pronunciation of brand names in the voice-over: ${a}`,
  },

  /* ---------- דמויות, מוצר ולוק ---------- */
  {
    id: 'locked_assets',
    stage: 'visual',
    source: 'dna',
    format: 'multi',
    q: 'מה חייב להופיע בדיוק כמו שהוא?',
    why: 'מקור שלא ננעל בהתחלה נבנה מחדש באמצע ההפקה',
    options: () => strip(ASSETS),
    carry: true,
    default: () => 'המערכת מחפשת לבד אצל הלקוח, באתר ובחנויות. מה שלא נמצא לא מומצא',
    check: alone('אין, הכול נוצר'),
    decision: (a) => (a === 'none' ? 'No locked assets: everything is generated.' : `Must appear exactly as it is, never re-invented: ${inEnglish(ASSETS, a)}`),
  },
  {
    id: 'locked_assets.where',
    stage: 'visual',
    source: 'dna',
    format: 'link',
    max: 600,
    q: 'איפה הקבצים האלה?',
    why: 'קישור או נתיב לתיקייה אחת',
    carry: true,
    default: () => 'חיפוש עצמאי אצל הלקוח. פריט שלא נמצא יוצא מתוכנית השוטים ומדווח',
    skipIf: (f) => !(f.answers['locked_assets'] ?? '').split(',').some((x) => x && x !== 'none'),
    decision: (a) => `Source files of the locked assets: ${a}`,
  },
  {
    id: 'locked_assets.logo',
    stage: 'visual',
    source: 'brief',
    field: 'brandLogo',
    format: 'link',
    q: 'איפה הלוגו הרשמי?',
    why: 'הלוגו מופיע בכרטיס הסיום',
    default: () => 'הגרסה הגדולה מאתר המותג',
  },
  {
    id: 'people_casting',
    stage: 'visual',
    source: 'dna',
    format: 'multi',
    q: 'מי מופיע בסרטון, ויש דיבור למצלמה או רגע רגשי?',
    why: 'ליהוק ומראה הם הסיבה הראשונה לסבבי תיקון',
    options: () => strip(CASTING),
    carry: true,
    default: (f) => `ליהוק חדש של דמות אחת או 2${isIsrael(market(f)) ? ', ישראליות' : ''}, פנים ספציפיות ולא דוגמניות, משחק רגוע, בלי דיבור למצלמה`,
    skipIf: (f) => isMotionOnly(f.project.brief) || (f.project.brief.characters.some((c) => (c.name + c.description).trim()) && !f.answers['people_casting']),
    check: alone('בלי אנשים'),
    decision: (a) => `Casting: ${inEnglish(CASTING, a)}`,
  },
  {
    id: 'people_casting.desc',
    stage: 'visual',
    source: 'dna',
    format: 'text',
    max: 500,
    q: 'איך הם נראים, ומה אסור? גיל, מראה, לבוש, מקום',
    why: 'פנים ספציפיות במקום "דמות גנרית"',
    default: () => 'ליהוק לפי הקהל, קצת צעיר מהגיל הנקוב, עם 3 מועמדים לכל תפקיד',
    skipIf: (f) => noPeople(f) || !casting(f).some((x) => x === 'new1' || x === 'new2') || f.project.brief.characters.some((c) => (c.name + c.description).trim()),
    decision: (a) => `Casting, wardrobe and location notes: ${a}`,
  },

  /* ---------- מוזיקה ---------- */
  {
    id: 'music',
    stage: 'music',
    source: 'policy',
    policyKey: 'music',
    format: 'choice',
    q: 'מוזיקה?',
    why: 'המוזיקה נבחרת לפי תיאור, ותמיד נגמרת בפייד של 2 שניות',
    options: () => [opt('auto', 'לבחור בשבילי'), opt('none', 'בלי מוזיקה')],
  },
  {
    id: 'music.brief',
    stage: 'music',
    source: 'policy',
    policyKey: 'musicBrief',
    format: 'text',
    max: 400,
    q: 'קישור למוזיקה הנכונה, או 3 מילים ומילה אחת שאסור שתהיה',
    why: 'המערכת לא שומעת טעם. 3 מילים שלך שוות יותר מניחוש',
    default: () => 'לפי הטון והאורך של הסרטון',
    skipIf: (f) => f.policy.music === 'none',
  },

  /* ---------- עריכה וסיום ---------- */
  {
    id: 'market_language_captions',
    stage: 'edit',
    source: 'policy',
    policyKey: 'captions',
    format: 'choice',
    q: 'כתוביות לקריינות?',
    why: 'קובץ כתוביות נפרד מצורף בכל מקרה',
    options: () => [opt('auto', 'כמו בסרטון הקודם של הלקוח. לקוח חדש: בלי'), opt('on', 'עם כתוביות'), opt('off', 'בלי כתוביות')],
    skipIf: (f) => !f.project.brief.voiceoverNeeded,
  },
  {
    id: 'length_formats.versions',
    stage: 'edit',
    source: 'policy',
    policyKey: 'versions',
    format: 'multi',
    q: 'צריך גרסאות ביחס נוסף?',
    why: 'התמונות מתוכננות מראש כך שייחתכו נכון',
    options: (f) => ['9:16', '16:9', '1:1', '4:5'].filter((a) => a !== f.project.brief.aspectRatio).map((a) => opt(a, ASPECT_LABELS[a])),
    default: () => 'רק המאסטר',
  },
  {
    id: 'goal_cta.endcard',
    stage: 'edit',
    source: 'dna',
    format: 'text',
    max: 300,
    q: 'מה כתוב בכרטיס הסיום?',
    why: 'טקסט סופי וקצר, בלי כתובת ארוכה',
    carry: sameGoal,
    default: () => 'לוגו והקריאה לפעולה',
    decision: (a) => `End card text (exact): ${a}`,
  },
];

const BY_ID = new Map(QUESTIONS.map((d) => [d.id, d]));
export const questionById = (id: string) => BY_ID.get(id);
