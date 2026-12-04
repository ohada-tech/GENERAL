/**
 * שער התסריט — החלק שנמדד בקוד: טביעת האצבע של הטקסט שנשפט, בדיקות עם מזהה כלל, הרף המכויל,
 * וכללי ה-DNA שהשופט חייב לענות עליהם אחד אחד. בלי קריאות למודל ובלי כתיבה למסד.
 */
import {
  BANNED_HE,
  QA_RUBRIC,
  countWords,
  defaultPolicy,
  emptyBrief,
  wordsPerSecond,
  type Brief,
  type DnaCheckHow,
  type DnaRule,
  type DnaStage,
  type DnaStrength,
  type Project,
  type QaCriterion,
  type QaReport,
  type QualityIssue,
} from '@apos/shared';
import type { Ctx } from '../context.js';
import { parse } from '../db/db.js';
import { getProject } from '../db/repo.js';
import { QA_JSON_SCHEMA, qaSystemPrompt } from '../providers/prompts.js';
import type { ScriptDraft } from '../providers/types.js';
import { scriptChecks } from './creative-checks.js';
import * as dna from './dna.js';
import { projectPolicy } from './preflight.js';
import { artifactOf } from './quality.js';

type Copy = Pick<ScriptDraft, 'title' | 'logline' | 'scenes'>;

/** מה שהשופט החזיר + מה שקושר אותו לטקסט. נשמר בתוך content.qa; מי שלא מכיר את השדות מתעלם מהם */
export type JudgedQa = QaReport & {
  /** טביעת האצבע של הטקסט שנשפט */
  artifact?: string;
  /** גרסת ניסוח השופט */
  promptHash?: string;
  /** השופט ענה תשובה שלמה (אחרת הציון לא אומר כלום) */
  valid?: boolean;
  rulesChecked?: string[];
  /** הרף שלפיו נקבע passed */
  threshold?: number;
};

/**
 * הטקסט שנשפט: כותרת, לוגליין, תפקיד, קריינות, טקסט על המסך ותזמון. "מה רואים" לא כאן:
 * Claude משלים אותו אחרי השיפוט כשהקופי נעול, והוא נבדק בסטורי בורד.
 */
export const scriptArtifact = (c: Copy): string =>
  artifactOf(c.title, c.logline, ...c.scenes.flatMap((s) => [s.storyRole, s.narration, s.onScreenText, Number(s.estDurationSec) || 0]));

/* ---------- הרף ---------- */

export const DEFAULT_MIN_QA = 72;
export const MIN_QA_FLOOR = 60;
export const MIN_QA_CEIL = 80;
export const META_MIN_QA = 'script_min_qa';
export const META_CALIBRATION = 'script_calibration';

export const metaGet = (ctx: Ctx, key: string): string | null =>
  (ctx.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;

export interface ScriptThreshold {
  value: number;
  from: 'project' | 'calibrated' | 'default';
}

/** הרף של הפרויקט: מה שהבעלים קבע (בפרויקט או כברירת מחדל של הסטודיו), אחרת המכויל, אחרת 72 */
export function scriptThreshold(ctx: Ctx, projectId: string): ScriptThreshold {
  const own = Number(safe(() => projectPolicy(ctx, projectId).scriptMinQa, DEFAULT_MIN_QA));
  if (Number.isFinite(own) && own !== DEFAULT_MIN_QA) return { value: own, from: 'project' };
  // 72 הוא גם ברירת המחדל של הסכמה: נחשב בחירה רק אם נכתב במפורש, ולא כחלק ממדיניות שנשמרה כולה
  const row = ctx.db.prepare('SELECT policy FROM preflight WHERE project_id = ?').get(projectId) as { policy: string } | undefined;
  const raw = parse<Record<string, unknown>>(row?.policy, {});
  const full = Object.keys(defaultPolicy()).every((k) => k in raw);
  if (raw && 'scriptMinQa' in raw && !full) return { value: DEFAULT_MIN_QA, from: 'project' };
  const cal = Number(metaGet(ctx, META_MIN_QA) ?? NaN);
  if (Number.isFinite(cal) && cal >= MIN_QA_FLOOR && cal <= MIN_QA_CEIL) return { value: cal, from: 'calibrated' };
  return { value: DEFAULT_MIN_QA, from: 'default' };
}

/** כללים שנפלו שוב ושוב גם על תסריטים שאושרו: מוצגים, אבל לא חוסמים */
export function noisyRules(ctx: Ctx): Set<string> {
  const c = parse<{ noisyRules?: unknown }>(metaGet(ctx, META_CALIBRATION), {});
  return new Set(Array.isArray(c?.noisyRules) ? c.noisyRules.map(String) : []);
}

/** כלל DNA עם המזהה של בדיקת קוד שולט בה: כבוי = לא נבדק, "העדפה" = הערה בלבד */
export function tuneIssues<T extends QualityIssue>(ctx: Ctx, issues: T[]): T[] {
  if (!issues.length) return issues;
  const rows = safe(() => ctx.db.prepare('SELECT id, strength, status FROM dna_rules').all() as Array<{ id: string; strength: string; status: string }>, []);
  const by = new Map(rows.map((r) => [r.id, r]));
  return issues
    .filter((i) => by.get(i.ruleId ?? '')?.status !== 'off')
    .map((i) => (i.severity === 'fail' && by.get(i.ruleId ?? '')?.strength === 'prefer' ? { ...i, severity: 'warn' as const } : i));
}

function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn() ?? fallback;
  } catch {
    return fallback;
  }
}

/* ---------- טקסט ---------- */

/** להשוואת ציטוטים: בלי ניקוד, גרשיים, פיסוק ורווחים כפולים */
export const plainText = (s: string): string =>
  String(s ?? '')
    .normalize('NFKC')
    .replace(/[֑-ׇ]/g, '')
    .replace(/["'`׳״“”‘’«»]/g, '')
    .replace(/[^\p{L}\p{N}%+₪$]+/gu, ' ')
    .trim()
    .toLowerCase();

/** הציטוט באמת נמצא בטקסט: מילה במילה, או לפחות 75% מהמילים שלו באותו קטע. כמה ציטוטים מופרדים ב-… : מספיק אחד */
export function quotedIn(texts: string[], quote: string): boolean {
  const all = texts.map(plainText).filter(Boolean);
  return String(quote ?? '')
    .split(/\.{2,}|…|\s[|/]\s|\n/)
    .map(plainText)
    .filter((q) => q.length >= 4)
    .some((q) => {
      if (all.some((t) => ` ${t} `.includes(` ${q} `))) return true;
      const words = q.split(' ');
      if (words.length < 3) return false;
      return all.some((t) => {
        const set = new Set(t.split(' '));
        return words.filter((w) => set.has(w)).length / words.length >= 0.75;
      });
    });
}

const textsOf = (s: Copy): string[] => [
  s.title,
  s.logline,
  ...s.scenes.map((x) => x.narration),
  ...s.scenes.map((x) => x.onScreenText),
  ...s.scenes.map((x) => x.visualAction),
  ...s.scenes.map((x) => `${x.narration} ${x.onScreenText} ${x.visualAction} ${x.notes}`),
];

const hebrewBrief = (b: Pick<Brief, 'language'>) => !b.language || /עברית|hebrew|^he/i.test(b.language);
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const short = (s: string, n = 60) => {
  const t = s.trim().replace(/\s+/g, ' ');
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/* ---------- קצב לפי סוג הסרטון ---------- */

export interface PaceRange {
  label: string;
  min: number;
  max: number;
}
const GENRE_PACE: Array<PaceRange & { re: RegExp }> = [
  { re: /dialog|testimonial|דיאלוג|עדו(ת|יות)/i, label: 'דיאלוג', min: 1.5, max: 1.75 },
  { re: /real-?estate|land|נדל|קרקע/i, label: 'נדל״ן', min: 1.9, max: 2.9 },
  { re: /b2b|corporate|brand-?(film|story)|calm|תדמית/i, label: 'תדמית רגועה', min: 1.65, max: 2.0 },
  { re: /app|saas|service|ecom|product|jobs|course|performance|אפליקציה|שירות|מוצר|דרושים/i, label: 'שירות ומוצר', min: 1.7, max: 2.5 },
];

const briefText = (b: Brief) => [b.videoType, b.goal, b.productOrService].join(' \n ');
const isRealEstate = (b: Brief, genres: string[]) => genres.some((g) => /real-?estate|land|נדל/i.test(g)) || /נדל|קרקע|מגרש|דירות|real estate/i.test(briefText(b));

/** סוגי הסרטון לפי ה-DNA. בלי DNA הטווח רחב: זיהוי לפי מילים באפיון לא מדויק מספיק כדי להכשיל */
export function paceRange(b: Brief, genres: string[]): PaceRange {
  if (!hebrewBrief(b)) return { label: 'אנגלית', min: 2.0, max: 2.7 };
  for (const g of GENRE_PACE) if (genres.some((x) => g.re.test(x))) return { label: g.label, min: g.min, max: g.max };
  if (isRealEstate(b, genres)) return { label: 'נדל״ן', min: 1.6, max: 2.9 };
  return { label: 'כללי', min: 1.5, max: 2.5 };
}

export const genresOf = (ctx: Ctx, projectId: string): string[] => safe(() => dna.projectGenres(ctx, projectId).map((g) => `${g.id} ${g.label}`), []);

/* ---------- שם המותג ---------- */

/** השם כמו שהלקוח כותב אותו. sure = הוא מופיע גם באפיון עצמו, כלומר זה המותג ולא רק איש הקשר */
export function brandName(p: Pick<Project, 'clientName' | 'brief'>): { name: string; sure: boolean } {
  const name = String(p.clientName ?? '')
    .replace(/\([^)]*\)/g, ' ')
    .split(/\s[–—|/]\s|\s-\s/)[0]
    .trim()
    .replace(/\s+/g, ' ');
  if (plainText(name).length < 2) return { name: '', sure: false };
  const b = p.brief;
  const host = (b.website || '').replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/?#]/)[0].split('.')[0].toLowerCase();
  const where = [b.productOrService, b.keyMessage, b.goal, b.notes, b.cta, b.brandLogo].join(' ').toLowerCase();
  return { name, sure: where.includes(name.toLowerCase()) || (!!host && host === plainText(name).replace(/[^a-z0-9]/g, '')) };
}

const distanceOne = (a: string, b: string): boolean => {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  const [s, l] = a.length <= b.length ? [a, b] : [b, a];
  let i = 0;
  while (i < s.length && s[i] === l[i]) i++;
  return s.length === l.length ? s.slice(i + 1) === l.slice(i + 1) : s.slice(i) === l.slice(i + 1);
};

/** כל כתיב אחר של אותו שם בטקסט (אותיות, רווח, מקף, סימן). ריק = תמיד כתוב כמו שהלקוח כותב */
export function brandVariants(name: string, text: string): string[] {
  const out = new Set<string>();
  if (!name || !text) return [];
  if (/[A-Za-z]/.test(name)) {
    const parts = name.match(/[A-Za-z0-9]+/g) ?? [];
    if (parts.join('').length < 3) return [];
    const re = new RegExp(`(?<![A-Za-z0-9@#/._-])${parts.map(esc).join('[\\s._-]*')}[+™®]*(?![A-Za-z0-9]|\\.[a-z]{2,})`, 'gi');
    for (const m of text.matchAll(re)) {
      // "name!" / "name." בסוף משפט הם עדיין השם עצמו
      if (m[0] === name || text.startsWith(name, m.index)) continue;
      out.add(m[0]);
    }
    return [...out];
  }
  const words = name.split(' ');
  if (words.length > 1) {
    const re = new RegExp(`(?<![א-ת])[ובלמכהש]?${words.map(esc).join('[-־_]?')}(?![א-ת])`, 'g');
    for (const m of text.matchAll(re)) if (!m[0].includes(name)) out.add(m[0]);
    return [...out];
  }
  if (name.length < 5) return [];
  for (const t of new Set(text.match(/[א-ת'״׳"]+/g) ?? [])) {
    const forms = [t, ...(/^[ובלמכהש]/.test(t) ? [t.slice(1)] : [])];
    if (forms.includes(name)) continue;
    if (forms.some((f) => f.length >= 5 && distanceOne(f, name))) out.add(t);
  }
  return [...out];
}

/* ---------- בדיקות קוד ---------- */

const HE_NUMBERS =
  'שתיים|שניים|שלוש|שלושה|ארבע|ארבעה|חמש|חמישה|שישה|שבעה|שמונה|תשע|תשעה|עשר|עשרה|עשרים|שלושים|ארבעים|חמישים|שישים|שבעים|שמונים|תשעים|מאתיים|אלפיים';
const NUMBER_HE = new RegExp(`(?<![א-ת])[ובלמכהש]{0,2}(?:${HE_NUMBERS})(?![א-ת])`, 'g');
const NUMBER_EN = /\b(two|three|four|five|six|seven|eight|nine|ten|twelve|twenty|thirty|forty|fifty|sixty|hundred)\b/gi;
const DASH = /[–—]/;
const BROCHURE = [...BANNED_HE, 'בעולם של היום'];
const PHONE = /(?<!\d)0\d{1,2}[-\s]?\d{3}[-\s]?\d{4}(?!\d)|\*\d{3,5}/;
const CALL_US = /חייגו|חייג |התקשר|צלצל|לשיחה|וואטסאפ|ווטסאפ|שלחו (לנו )?הודעה/;
const PAID = /ממומנ|ממומן|קמפיין|לידים|paid|performance|\bads?\b/i;
const FINE_PRINT = /ט\.?ל\.?ח|להמחשה בלבד|בכפוף לתקנון|אין באמור|התמונות להמחשה/;
const SPEED_NOTE = /הילוך איטי|סלואו|slow[\s-]?mo(tion)?|מואץ|מואטת?|האצה|speed[\s-]?ramp/i;
const PROMISE = /תרוויחו|לעשות כסף|תשואה|מובטח/;
const SMALL = new Set(
  'של את על עם אל גם או כי אם זה זו זאת הוא היא הם הן יש אין כל כמו עד מן לפי כדי בין אחרי לפני אבל רק כבר עוד מאוד לא כן אני אתה אתם אתן אנחנו לך לכם לנו שלך שלכם שלנו מה מי איך למה איפה מתי הכל הכול פה כאן שם ואז the a an of to in on and or is are be you your it this that for with by at from we our'.split(' '),
);

const words = (s: string) => plainText(s).split(' ').filter(Boolean);
const content = (s: string) => words(s).filter((w) => w.length > 2 && !SMALL.has(w));

export interface CodeCheckOpts {
  /** טקסט שהבעלים או הלקוח כתבו: הם קובעים את הסגנון, ולכן רק שם המותג חוסם */
  trusted?: boolean;
  source?: string;
}

/** מזהי בדיקות הקוד (נשמרים בדוח כ"מה נבדק") */
export const SCRIPT_CODE_RULES = [
  'script.empty',
  'script.demo',
  'script.pace-long',
  'script.pace-short',
  'script.timing',
  'script.scene-timing',
  'script.brand-spelling',
  'script.brand-missing',
  'script.brand-late',
  'script.dash',
  'script.digits',
  'script.banned',
  'script.phone',
  'script.fine-print',
  'script.screen-punct',
  'script.screen-lines',
  'script.screen-echo',
  'script.hook',
  'script.questions',
  'script.sentences',
  'script.repeats',
  'script.cta',
  'script.promise',
  'script.speed-notes',
  'script.shot-list',
  'script.too-many-scenes',
  'script.address',
  'script.same-opening',
] as const;

/** בדיקות שנשארות חוסמות גם בטקסט של הבעלים */
const ALWAYS = new Set(['script.empty', 'script.demo', 'script.brand-spelling']);

const LEGACY: Array<[RegExp, string, string]> = [
  [/^סך הזמנים/, 'script.timing', 'לתקן את זמני הסצנות כך שהסכום יהיה באורך שבאפיון (סטייה של עד 10%)'],
  [/מילים צריכות כ-/, 'script.scene-timing', 'להאריך את זמן הסצנה כך שאפשר להגיד את הקריינות שלה בקצב טבעי, או לקצר את המשפט'],
  [/רשימת שוטים/, 'script.shot-list', 'להשאיר בתסריט מה רואים במשפט אחד. פירוק לשוטים שייך לסטורי בורד'],
  [/יותר מדי נושאים/, 'script.too-many-scenes', 'לאחד סצנות שאומרות אותו דבר ולהשאיר רעיון אחד'],
  [/^פנייה חוזרת/, 'script.address', 'להוריד את רוב מופעי "אתם / שלכם": אומרים פעם אחת וממשיכים'],
  [/נפתחות באותה מילה/, 'script.same-opening', 'לפתוח את הסצנה השנייה במילה אחרת'],
];

/** כל מה שאפשר למדוד בתסריט בלי מודל, עם מזהה כלל ומשפט תיקון שאפשר לשלוח לכותב */
export function scriptCodeIssues(ctx: Ctx, projectId: string, script: Copy, opts: CodeCheckOpts = {}): QualityIssue[] {
  const p = getProject(ctx.db, projectId);
  const b = p?.brief ?? emptyBrief();
  const genres = genresOf(ctx, projectId);
  const out: QualityIssue[] = [];
  const add = (ruleId: (typeof SCRIPT_CODE_RULES)[number], severity: QualityIssue['severity'], issue: string, fix: string) =>
    out.push({ ruleId, severity, issue, fix, source: 'code', level: 'script' });

  const scenes = script.scenes;
  const said = scenes.map((s) => s.narration.trim()).filter(Boolean);
  const narration = said.join(' \n ');
  const total = scenes.reduce((a, s) => a + countWords(s.narration), 0);
  const he = hebrewBrief(b);
  const voiced = b.voiceoverNeeded !== false;

  if (opts.source === 'demo') add('script.demo', 'fail', 'תוכן הדגמה, לא תסריט', 'לייצר תסריט אמיתי מהאפיון');
  if (!scenes.length || (voiced && !total)) {
    add('script.empty', 'fail', scenes.length ? 'אין קריינות בתסריט, והאפיון דורש קריינות' : 'התסריט ריק', 'לייצר תסריט מלא מהאפיון');
    return finish(ctx, out, opts);
  }

  /* קצב: מילים חלקי האורך שבאפיון (בטקסט של הבעלים: האורך שהוא עצמו תכנן, אם הוא ארוך יותר) */
  const planned = scenes.reduce((a, s) => a + (Number(s.estDurationSec) || 0), 0);
  const sec = opts.trusted ? Math.max(b.durationSec ?? 0, planned) : (b.durationSec ?? 0);
  if (voiced && sec && total) {
    const range = paceRange(b, genres);
    const wps = total / sec;
    const max = Math.floor(sec * range.max);
    const min = Math.ceil(sec * range.min);
    const rate = wps.toFixed(1);
    if (wps > range.max * 1.1) add('script.pace-long', 'fail', `קריינות ארוכה מדי: ${total} מילים ב-${sec} שניות (${rate} מילים לשנייה, ${range.label} עד ${range.max})`, `להוריד לפחות ${total - max} מילים, עד ${max}. מוחקים משפטים שלמים ומשאירים את ההוק ואת ה-CTA. לא מאיצים`);
    else if (wps > range.max) add('script.pace-long', 'warn', `הקריינות מעט ארוכה: ${total} מילים ב-${sec} שניות (${range.label} עד ${range.max} לשנייה)`, `לקצר לכ-${max} מילים`);
    else if (wps < range.min * 0.9) {
      // תסריט דליל הוא תקלה, אבל רק חסר קיצוני חוסם: דיאלוג וסרט שקט קצרים בכוונה
      const bare = wps < range.min * 0.75 && !/דיאלוג|רגוע/.test(range.label);
      add('script.pace-short', bare ? 'fail' : 'warn', `קריינות קצרה מדי: ${total} מילים ב-${sec} שניות (${rate} מילים לשנייה, ${range.label} מ-${range.min})`, `להוסיף כ-${min - total} מילים שמקדמות את הסיפור (רגע אמיתי, תוצאה, הוכחה), בלי פיצ׳רים חדשים`);
    }
  }

  /* שם המותג */
  const { name, sure } = p ? brandName(p) : { name: '', sure: false };
  const seen = [script.title, script.logline, ...said, ...scenes.map((s) => s.onScreenText)].join(' \n ');
  if (name) {
    const bad = brandVariants(name, seen);
    const exact = seen.includes(name);
    const latin = /[A-Za-z]/.test(name);
    if (bad.length) {
      // מילה אנגלית רגילה באותיות קטנות בתוך טקסט אנגלי, או הטיה של שם שכתוב נכון במקום אחר, הן לא טעות ודאית
      const maybe = latin ? !he && bad.every((x) => x === name.toLowerCase()) : exact;
      add('script.brand-spelling', maybe ? 'warn' : 'fail', `שם המותג כתוב אחרת: ${bad.slice(0, 3).map((x) => `"${x}"`).join(', ')} במקום "${name}"`, `לכתוב את שם המותג בדיוק "${name}" בכל מקום`);
    }
    const visual = scenes.map((s) => s.visualAction).join(' ');
    if (!exact && !bad.length && sure) {
      if (!visual.includes(name)) add('script.brand-missing', 'fail', `שם המותג "${name}" לא נאמר ולא מופיע בתסריט`, `להכניס את "${name}" לקריינות עד שנייה 12 ולכרטיס הסיום`);
    } else if (exact && sure && voiced && b.durationSec && !isRealEstate(b, genres)) {
      const at = narration.indexOf(name);
      const before = at < 0 ? Infinity : countWords(narration.slice(0, at)) / wordsPerSecond(b.language);
      const limit = b.durationSec > 60 ? b.durationSec * 0.4 : 12;
      if (at < 0) add('script.brand-late', 'warn', `שם המותג "${name}" לא נאמר בקריינות`, `להגיד את "${name}" בקריינות במשפט אחד שמסביר מה הוא עושה`);
      else if (before > limit && b.durationSec > 20) add('script.brand-late', 'warn', `שם המותג נאמר לראשונה רק בשנייה ${Math.round(before)}`, `להקדים את "${name}" עד שנייה ${Math.round(limit)} במשפט אחד שמסביר מה הוא עושה`);
    }
  }

  /* מקפים, מספרים, ביטויי ברושור */
  const dashSaid = scenes.findIndex((s) => DASH.test(s.narration) || DASH.test(s.onScreenText));
  if (dashSaid >= 0) {
    const s = scenes[dashSaid];
    add('script.dash', 'fail', `מקף ארוך בטקסט של סצנה ${dashSaid + 1}: "${short(DASH.test(s.narration) ? s.narration : s.onScreenText)}"`, `סצנה ${dashSaid + 1}: להחליף את המקף בפסיק, בנקודה או במילה "עד"`);
  } else if (DASH.test(`${script.title} ${script.logline} ${scenes.map((s) => `${s.visualAction} ${s.notes}`).join(' ')}`)) {
    add('script.dash', 'warn', 'מקף ארוך בכותרת או בתיאור', 'להחליף מקפים ארוכים בפסיק או בנקודה אמצעית');
  }
  const num = he ? NUMBER_HE : NUMBER_EN;
  scenes.forEach((s, i) => {
    const onScreen = [...s.onScreenText.matchAll(num)].map((m) => m[0]);
    if (onScreen.length) add('script.digits', 'fail', `מספר במילים על המסך בסצנה ${i + 1}: "${onScreen.slice(0, 2).join('", "')}"`, `סצנה ${i + 1}: לכתוב את המספר על המסך בספרות`);
  });
  const spoken = [...narration.matchAll(num)].map((m) => m[0]);
  if (he && spoken.length) add('script.digits', 'warn', `מספרים כתובים במילים בקריינות: "${[...new Set(spoken)].slice(0, 3).join('", "')}"`, 'לכתוב מספרים בספרות בתסריט. הכתיב להקראה נוצר בקובץ ההקלטה');
  if (he) {
    const banned = BROCHURE.filter((x) => narration.includes(x) || scenes.some((s) => s.onScreenText.includes(x)));
    if (banned.length) add('script.banned', 'fail', `ביטוי ברושור: ${banned.map((x) => `"${x}"`).join(', ')}`, `להוריד ${banned.map((x) => `"${x}"`).join(', ')} ולהגיד את התוצאה במילים של בן אדם`);
  }

  /* ערוץ ממומן, אותיות קטנות, הבטחות */
  const paid = PAID.test([b.videoType, b.goal, ...b.platforms].join(' '));
  if (PHONE.test(narration)) add('script.phone', paid ? 'fail' : 'warn', 'מספר טלפון בקריינות', 'להוריד את מספר הטלפון מהקריינות. הפעולה: להשאיר פרטים או ללחוץ. המספר שייך לכרטיס הסיום');
  else if (paid && CALL_US.test(said.at(-1) ?? '')) add('script.phone', 'warn', `קריאה לשיחה או להודעה במודעה ממומנת: "${short(said.at(-1) ?? '')}"`, 'להחליף את הקריאה לפעולה ב"השאירו פרטים" או "לחצו", כמו שהמודעה עובדת');
  const fine = said.find((x) => FINE_PRINT.test(x));
  if (fine) add('script.fine-print', 'warn', `הבהרה משפטית בקריינות: "${short(fine)}"`, 'להעביר את ההבהרה לשורה דקה בשולי הפריים');
  if (isRealEstate(b, genres) && PROMISE.test(narration)) add('script.promise', 'warn', `הבטחה כספית בקריינות: "${short(said.find((x) => PROMISE.test(x)) ?? '')}"`, 'לנסח מתון ונדל״ני ("זה הזמן לבדוק"), בלי תשואה ובלי הבטחת רווח');

  /* טקסט על המסך */
  scenes.forEach((s, i) => {
    const t = s.onScreenText.trim();
    if (!t) return;
    const lines = t.split(/\n|\s\|\s|\s\/\s/).filter((x) => x.trim()).length;
    if (lines > 2 && i < scenes.length - 1) add('script.screen-lines', 'warn', `סצנה ${i + 1}: ${lines} שורות טקסט על המסך`, `סצנה ${i + 1}: עד 2 שורות בכל רגע. לפצל לפעימות שמחליפות זו את זו`);
    if (/[.,](?=\s|$)/.test(t.replace(/\d[.,]\d/g, ''))) add('script.screen-punct', 'warn', `סצנה ${i + 1}: נקודה או פסיק בטקסט על המסך`, `סצנה ${i + 1}: להוריד נקודות ופסיקים מהטקסט על המסך (מותר ? ו-!)`);
    const w = content(t);
    const n = new Set(content(s.narration));
    if (w.length >= 3 && w.filter((x) => n.has(x)).length / w.length >= 0.6) add('script.screen-echo', 'warn', `סצנה ${i + 1}: הטקסט על המסך חוזר על הקריינות`, `סצנה ${i + 1}: להשאיר על המסך רק מה שלא נאמר (מספר, שם, הצעה), או להוריד`);
  });

  /* הוק, שאלות, משפטים, חזרות, CTA */
  if (voiced) {
    const hook = scenes[0]?.narration.trim() ?? '';
    const n = countWords(hook);
    const [lo, hi] = isRealEstate(b, genres) ? [4, 12] : [5, 18];
    if (hook && (n < lo || n > hi)) add('script.hook', 'warn', `סצנת הפתיחה ${n < lo ? 'קצרה' : 'ארוכה'}: ${n} מילים`, `פתיחה שלמה שעומדת לבד, ${lo} עד ${hi} מילים: למי מדברים ועל מה`);
    const q = (s: string) => (s.match(/\?/g) ?? []).length;
    if (q(hook) > 1 || q(narration) > 2) add('script.questions', 'warn', `${q(narration)} שאלות בתסריט${q(hook) > 1 ? `, ${q(hook)} מהן בפתיחה` : ''}`, 'להשאיר שאלה אחת בפתיחה ועד 2 בכל התסריט');
    const sentences = narration.split(/[.!?…\n]+/).map(countWords).filter(Boolean);
    const avg = sentences.reduce((a, x) => a + x, 0) / (sentences.length || 1);
    const longest = Math.max(0, ...sentences);
    if (longest > 20 || avg > 11) add('script.sentences', 'warn', longest > 20 ? `משפט של ${longest} מילים` : `משפטים ארוכים: ${avg.toFixed(1)} מילים בממוצע`, 'לפרק למשפטים שאפשר לשמוע פעם אחת: 6 עד 10 מילים בממוצע, עד 20');
    const brandWords = new Set(words(name));
    const count = new Map<string, number>();
    for (const w of content(narration)) if (!brandWords.has(w)) count.set(w, (count.get(w) ?? 0) + 1);
    const cap = (b.durationSec ?? 30) <= 25 ? 2 : 3;
    const over = [...count].filter(([, k]) => k > cap + (he ? 0 : 1)).map(([w, k]) => `"${w}" ${k} פעמים`);
    const bli = words(narration).filter((w) => w === 'בלי').length;
    if (bli > 4) over.push(`"בלי" ${bli} פעמים`);
    if (over.length) add('script.repeats', 'warn', `חזרות: ${over.slice(0, 3).join(', ')}`, `להשאיר כל מילה מרכזית עד ${cap} פעמים ולהגיד כל דבר פעם אחת`);
    const cta = content(b.cta);
    const last = [said.at(-1) ?? '', scenes.at(-1)?.onScreenText ?? '', scenes.at(-1)?.narration ?? ''].join(' ');
    if (cta.length >= 2) {
      const end = new Set(content(last));
      if (cta.filter((w) => end.has(w)).length / cta.length < 0.4) add('script.cta', 'warn', `הקריאה לפעולה מהאפיון ("${short(b.cta)}") לא מופיעה בסוף`, `לסיים בקריאה לפעולה אחת, במילים של האפיון: "${short(b.cta)}"`);
    }
  }
  const speed = scenes.findIndex((s) => SPEED_NOTE.test(`${s.visualAction} ${s.notes}`));
  if (speed >= 0) add('script.speed-notes', 'warn', `סצנה ${speed + 1}: הוראת האטה או האצה`, `סצנה ${speed + 1}: להוריד את ההוראה. בלי הילוך איטי ובלי האצות`);

  // בדיקות המבנה הקיימות (תזמון, רשימות שוטים, פנייה חוזרת) — עם מזהה
  for (const text of scriptChecks(script, b).issues) {
    const m = LEGACY.find(([re]) => re.test(text));
    if (m) out.push({ ruleId: m[1], severity: 'warn', issue: text, fix: m[2], source: 'code', level: 'script' });
  }
  return finish(ctx, out, opts);
}

function finish(ctx: Ctx, list: QualityIssue[], opts: CodeCheckOpts): QualityIssue[] {
  const noisy = noisyRules(ctx);
  const tuned = tuneIssues(ctx, list).map((i) =>
    i.severity === 'fail' && ((opts.trusted && !ALWAYS.has(i.ruleId ?? '')) || noisy.has(i.ruleId ?? '')) ? { ...i, severity: 'warn' as const } : i,
  );
  return [...tuned.filter((i) => i.severity === 'fail'), ...tuned.filter((i) => i.severity === 'warn')].slice(0, 40);
}

/* ---------- כללי ה-DNA לשופט ---------- */

export interface JudgeRule {
  id: string;
  stage: DnaStage;
  strength: DnaStrength;
  rule: string;
  check: string;
  fix: string;
  how: DnaCheckHow;
}

/** הכללים הפעילים של הפרויקט לשלבים האלה, מהחזק לחלש (ריק כשאין DNA) */
export function dnaRules(ctx: Ctx, projectId: string, stages: DnaStage[]): JudgeRule[] {
  const full = safe(() => {
    const rulesFor = (dna as unknown as { rulesFor?: (c: Ctx, pid: string, s: DnaStage[]) => DnaRule[] }).rulesFor;
    return typeof rulesFor === 'function' ? rulesFor(ctx, projectId, stages).map((r): JudgeRule => ({ id: r.id, stage: r.stage, strength: r.strength, rule: r.rule, check: r.check, fix: r.fix, how: r.checkHow })) : null;
  }, null);
  return full ?? safe(() => dna.dnaChecks(ctx, projectId, stages).map((c): JudgeRule => ({ ...c, how: 'text' })), []);
}

const STRENGTH_ORDER: Record<DnaStrength, number> = { iron: 0, strong: 1, prefer: 2 };
export const ruleLine = (r: JudgeRule): string =>
  `[${r.id}] (${r.strength.toUpperCase()}) ${short(r.rule, 260)}${r.check ? ` — check: ${short(r.check, 220)}` : ''}${r.fix ? ` — fix: ${short(r.fix, 160)}` : ''}`;

/** עד maxChars, הברזל קודם: כלל שלא נכנס פשוט לא נשאל (ולא נספר כנבדק) */
export function packRules(rules: JudgeRule[], maxChars: number, maxIron = 40): JudgeRule[] {
  const sorted = [...rules].sort((a, b) => STRENGTH_ORDER[a.strength] - STRENGTH_ORDER[b.strength]);
  const out: JudgeRule[] = [];
  let size = 0;
  let iron = 0;
  for (const r of sorted) {
    if (r.strength === 'iron' && iron >= maxIron) continue;
    const n = ruleLine(r).length + 1;
    if (size + n > maxChars) continue;
    size += n;
    if (r.strength === 'iron') iron++;
    out.push(r);
  }
  return out;
}

/** ספירות ותזמון נמדדים בקוד — מודל שסופר מילים טועה */
const COUNTED = /מילים|תקציב|שני(?:ות|יה)|אורך|hash|voice id|words?\b|seconds?\b/i;

/** הכללים שהשופט עונה עליהם: כאלה שאפשר לראות בטקסט. כלל שהפיל גם תסריטים מאושרים יורד לדרגת "חזק" */
export function scriptJudgeRules(ctx: Ctx, projectId: string, maxChars = 9000): JudgeRule[] {
  const noisy = noisyRules(ctx);
  const list = dnaRules(ctx, projectId, ['concept', 'script', 'voice'])
    .filter((r) => r.strength !== 'prefer')
    .filter((r) => r.how === 'text' || (r.how === 'code' && r.stage !== 'voice' && !COUNTED.test(`${r.rule} ${r.check}`)))
    .map((r) => (r.strength === 'iron' && noisy.has(r.id) ? { ...r, strength: 'strong' as const } : r));
  return packRules(list, maxChars);
}

const s0 = { type: 'string' } as const;
const RULE_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['id', 'verdict', 'quote', 'missing', 'fix'],
    properties: { id: s0, verdict: { type: 'string', enum: ['ok', 'violated', 'unclear', 'not_applicable'] }, quote: s0, missing: s0, fix: s0 },
  },
} as const;

/** הסכמה של השופט; עם כללים נוסף להם מקום לתשובה */
export const judgeSchema = (withRules: boolean): object =>
  withRules ? { ...QA_JSON_SCHEMA, required: [...QA_JSON_SCHEMA.required, 'ruleChecks'], properties: { ...QA_JSON_SCHEMA.properties, ruleChecks: RULE_SCHEMA } } : QA_JSON_SCHEMA;

const RULES_HEAD = [
  "OWNER'S RULES. Besides the scores, check the script against the rules of the studio's owner listed below. This is a separate list: it never raises or lowers a score.",
  'ruleChecks: one entry for EVERY (IRON) rule below, and an entry for a (STRONG) rule only when it is clearly violated. verdict: "ok", "violated", "unclear" (the script alone cannot show it) or "not_applicable" (the rule is about another kind of video, another stage, or something this script does not do).',
  '"violated" needs proof: quote = the exact words from the script that break the rule (copied, not paraphrased); or, when the rule demands something that is absent, missing = the exact words that should have appeared, taken from the brief or the owner decisions. With neither, it is not a violation.',
  'Read each rule the way its owner meant it and do not stretch it to cases it was not written for. Word counts and timing were measured by code: never report them here. Where the brief or an owner decision explicitly asks for what a rule forbids, the brief wins: not_applicable.',
];
const rulesSection = (rules: JudgeRule[], lang: string) =>
  [...RULES_HEAD, `fix: for a violation only, one concrete ${lang} sentence telling the writer what to change.`, 'RULES:', ...rules.map(ruleLine)].join('\n');
const DECISIONS_LINE = 'OWNER DECISIONS in the brief are binding: a script that contradicts one of them is a critical failure (quote the decision and the line that contradicts it).';

/** ההנחיה המלאה לשופט התסריט */
export function judgeSystem(pc: Parameters<typeof qaSystemPrompt>[0], rules: JudgeRule[]): string {
  const lang = pc.brief.language?.match(/english|אנגל/i) ? 'English' : 'Hebrew';
  return [qaSystemPrompt(pc), pc.decisions?.trim() ? DECISIONS_LINE : '', rules.length ? rulesSection(rules, lang) : ''].filter(Boolean).join('\n\n');
}

/** גרסת השופט: הניסוח והסכמה. לא תוכן הכללים והאפיון, שמשתנים בין פרויקטים */
export const judgePromptHash = (): string =>
  artifactOf(JSON.stringify(judgeSchema(true)), qaSystemPrompt({ name: '', clientName: '', brief: emptyBrief() }), RULES_HEAD.join('\n'), DECISIONS_LINE);

export interface JudgeAnswer {
  scores?: Record<string, { score: number; evidence: string }>;
  detectors?: Record<string, { found: boolean; evidence: string }>;
  critical?: string[];
  unsupportedClaims?: string[];
  failStage?: string;
  fixes?: string[];
  ruleChecks?: Array<{ id?: string; verdict?: string; quote?: string; missing?: string; fix?: string }>;
}

/** תשובה שלמה: ציון בטווח עם ראיה לכל קריטריון, ורשימות שהן רשימות. אחרת הציון לא שווה כלום */
export function completeAnswer(d: JudgeAnswer | null | undefined): boolean {
  if (!d || typeof d !== 'object' || !Array.isArray(d.critical) || !Array.isArray(d.unsupportedClaims)) return false;
  return (Object.keys(QA_RUBRIC) as QaCriterion[]).every((k) => {
    const s = d.scores?.[k];
    return !!s && typeof s.score === 'number' && Number.isFinite(s.score) && s.score >= 0 && s.score <= QA_RUBRIC[k].max && !!String(s.evidence ?? '').trim();
  });
}

export interface RuleFinding {
  id: string;
  strength: DnaStrength;
  text: string;
  fix: string;
}
export interface RuleFindings {
  /** ענה על רוב כללי הברזל (אחרת הבדיקה לא נעשתה) */
  complete: boolean;
  checked: string[];
  violations: RuleFinding[];
}

/** רק הפרה מוכחת נספרת: ציטוט שנמצא בתסריט, או מילים נדרשות שבאמת חסרות בו */
export function ruleFindings(script: Copy, rules: JudgeRule[], answers: unknown): RuleFindings {
  const by = new Map(rules.map((r) => [r.id, r]));
  const list = Array.isArray(answers) ? (answers as NonNullable<JudgeAnswer['ruleChecks']>) : [];
  const texts = textsOf(script);
  const all = plainText(texts.join(' '));
  const checked = new Set<string>();
  const violations: RuleFinding[] = [];
  for (const a of list) {
    const r = by.get(String(a?.id ?? '').trim().replace(/^\[|\]$/g, ''));
    if (!r || checked.has(r.id)) continue;
    checked.add(r.id);
    if (a.verdict !== 'violated') continue;
    const quote = String(a.quote ?? '').trim();
    const missing = plainText(String(a.missing ?? ''));
    const has = new Set(all.split(' '));
    const lost = missing.length >= 3 && !` ${all} `.includes(` ${missing} `) && missing.split(' ').filter((w) => has.has(w)).length / missing.split(' ').length < 0.6;
    const found = quotedIn(texts, quote);
    if (!found && !lost) continue;
    violations.push({
      id: r.id,
      strength: r.strength,
      text: `${short(r.rule, 170)} · ${found ? `בתסריט: "${short(quote, 110)}"` : `חסר: "${short(String(a.missing), 110)}"`}`,
      fix: short(String(a.fix ?? '').trim() || r.fix || r.check, 260),
    });
  }
  const iron = rules.filter((r) => r.strength === 'iron');
  const answered = iron.filter((r) => checked.has(r.id)).length;
  return { complete: Array.isArray(answers) && (!iron.length || answered / iron.length >= 0.6), checked: [...checked], violations };
}

/* ---------- ההחלטה ---------- */

/** אורך הקריינות נמדד בקוד (לפי סוג הסרטון), ולכן טענת "חריגת תקציב" של השופט לא מפילה */
export const BUDGET_RE = /תקציב (ה)?(מילים|קריינות)|\d+\s*(\/|מול)\s*\d+\s*מילים|\d+\s*מילים מול|קריינות ארוכה מדי|word budget|word count/i;

/** דוח שופט שאפשר לסמוך עליו. דוחות ישנים בלי הסימון: כל קריטריון קיבל ראיה */
export function validQa(qa: JudgedQa | null | undefined): boolean {
  if (!qa) return false;
  if (typeof qa.valid === 'boolean') return qa.valid;
  return (Object.keys(QA_RUBRIC) as QaCriterion[]).every((k) => !!qa.scores?.[k]?.evidence?.trim()) && Number.isFinite(qa.total) && qa.total > 0;
}

export interface ScriptEvaluation {
  verdict: 'pass' | 'fail' | 'unsure';
  /** כשלים של השופט שחוסמים (בלי טענות אורך) */
  critical: string[];
  unsupported: string[];
  reason: string;
}

/** הסדר חשוב: קוד שנכשל ודאי, דוח חסר לא אומר כלום, ורק דוח שלם ונקי שעובר את הרף הוא מעבר */
export function evaluateScript(qa: JudgedQa | null, codeIssues: QualityIssue[], threshold: number): ScriptEvaluation {
  const critical = (qa?.critical ?? []).map(String).filter((c) => c.trim() && !BUDGET_RE.test(c));
  const unsupported = (qa?.unsupportedClaims ?? []).map(String).filter((c) => c.trim());
  const done = (verdict: ScriptEvaluation['verdict'], reason: string): ScriptEvaluation => ({ verdict, critical, unsupported, reason });
  const code = codeIssues.filter((i) => i.severity === 'fail');
  if (code.length) return done('fail', `${code[0].issue}${code.length > 1 ? ` (ועוד ${code.length - 1})` : ''}`);
  if (!qa) return done('unsure', 'הנוסח הזה עוד לא נשפט');
  if (!validQa(qa)) return done('unsure', 'תשובת השופט לא שלמה');
  if (critical.length) return done('fail', `כשל קריטי: ${short(critical[0], 160)}`);
  if (unsupported.length) return done('fail', `טענה בלי בסיס: ${short(unsupported[0], 160)}`);
  if (qa.total < threshold) return done('fail', `ציון ${qa.total}, הרף ${threshold}`);
  return done('pass', `ציון ${qa.total}, הרף ${threshold}`);
}
