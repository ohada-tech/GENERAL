/**
 * שכבת ה-DNA הקריאטיבי: מה מהכללים, המסמכים והראיות נכנס לכל פרומפט ולכל בדיקה.
 * התוכן נטען רק דרך ה-API (הריפו ציבורי). המחסן עצמו (ייבוא, עריכה, מסמכים) ב-dna-store.ts.
 * הכרעה כשכללים מתנגשים: החלטת פרויקט > לקוח > סוג סרטון > סטודיו, ובאותו היקף המאוחר גובר.
 */
import { DNA_STAGE_LABELS, DNA_STAGES, type DnaCheck, type DnaGenre, type DnaRule, type DnaStage, type DnaStrength } from '@apos/shared';
import { NotFoundError, type Ctx } from '../context.js';
import { parse } from '../db/db.js';
import { getProject } from '../db/repo.js';
import { byStrength, dnaGenres, dnaVersion, getDoc, listRules, sameClient, strengthRank } from './dna-store.js';
import { CONTAINED, JACCARD, nameKey, overlap, phraseMatcher, plain, repeatFinder, sameDirection, toks } from './dna-text.js';
import { playbookFor } from './knowledge.js';
import { FRESH_NOTE, lessonsFor, type LessonArea } from './learning.js';
import { decisionsText } from './preflight.js';

export * from './dna-store.js';

/** השלבים שנכנסים לכל כתיבה */
export const DNA_STAGES_FOR: Record<'script' | 'storyboard', DnaStage[]> = {
  script: ['brief', 'concept', 'script', 'voice'],
  storyboard: ['storyboard', 'image', 'motion'],
};

/* ---------- סוג הסרטון ---------- */

const GENRES_MAX = 4;
/** בטקסט ארוך מילה אחת היא מקרה, 2 מילים הן סימן */
const LONG_TEXT = 400;

/** סוגי הסרטון של הפרויקט: התשובה המפורשת בשאלות המקדימות, ואחריה התאמה לפי מילות המפתח באפיון */
export function projectGenres(ctx: Ctx, projectId: string): DnaGenre[] {
  const p = getProject(ctx.db, projectId);
  if (!p) return [];
  const all = dnaGenres(ctx);
  const answers = parse<Record<string, unknown> | null>((ctx.db.prepare('SELECT answers FROM preflight WHERE project_id = ?').get(projectId) as { answers: string } | undefined)?.answers, null);
  const given = answers?.genre;
  const picked: DnaGenre[] = [];
  for (const a of (Array.isArray(given) ? given : String(given ?? '').split(/[,;|\n]/)).map((x) => String(x).trim()).filter(Boolean)) {
    const g =
      all.find((x) => x.id === a.toLowerCase() || nameKey(x.label) === nameKey(a)) ??
      // סוג שאין לו מסמך אבל יש לו כללים
      (/^[a-z0-9-]+$/.test(a) && ctx.db.prepare('SELECT 1 FROM dna_rules WHERE scope = ? LIMIT 1').get(`genre:${a}`) ? { id: a, label: a, keywords: [], note: '' } : undefined);
    if (g && !picked.some((x) => x.id === g.id)) picked.push(g);
  }
  if (!all.length) return picked;
  const b = p.brief;
  const fields: Array<[string, number]> = [
    ...[b.videoType, b.productOrService, b.goal, p.name].map((t): [string, number] => [t, 3]),
    ...[b.visualStyle, b.targetAudience, b.keyMessage, b.tone, b.cta, b.constraints, b.inspirations, b.notes, b.concept].map((t): [string, number] => [t, 2]),
  ];
  const texts = fields.filter(([t]) => t?.trim()).map(([t, w]) => ({ weight: t.length > LONG_TEXT ? 1 : w, has: phraseMatcher(t) }));
  const scored = all
    .filter((g) => !picked.some((x) => x.id === g.id))
    .map((g) => ({ g, score: [...new Set(g.keywords)].reduce((n, k) => n + Math.max(0, ...texts.map((t) => (t.has(k) ? t.weight : 0))), 0) }))
    .filter((x) => x.score >= 2)
    .sort((x, y) => y.score - x.score);
  return [...picked, ...scored.map((x) => x.g)].slice(0, Math.max(GENRES_MAX, picked.length));
}

/* ---------- בחירת הכללים ---------- */

/** 0 סטודיו · 1 סוג סרטון · 2 לקוח · 3 פרויקט · -1 לא חל על הפרויקט */
type Rank = (scope: string) => number;

function rankFor(ctx: Ctx, projectId: string): Rank {
  const client = getProject(ctx.db, projectId)?.clientName ?? '';
  const genres = new Set(projectGenres(ctx, projectId).map((g) => g.id));
  const of = (scope: string) => {
    if (scope === 'studio') return 0;
    const at = scope.indexOf(':');
    const [kind, value] = [scope.slice(0, at), scope.slice(at + 1).trim()];
    if (kind === 'project') return value === projectId ? 3 : -1;
    if (kind === 'client') return sameClient(value, client) ? 2 : -1;
    return kind === 'genre' && genres.has(value) ? 1 : -1;
  };
  const memo = new Map<string, number>();
  return (scope) => {
    if (!memo.has(scope)) memo.set(scope, of(scope));
    return memo.get(scope)!;
  };
}

const ownerMade = (r: DnaRule) => r.origin === 'owner' || r.ownerEdited;
/** באותו היקף כלל יוצא רק כשהנוסחים כמעט זהים, כדי שחריג לא ימחק את הכלל שהוא חריג ממנו */
const SAME_SCOPE = 0.75;

/** מי משני כללים על אותו נושא מפסיד, אם הם באמת מתנגשים (או חוזרים זה על זה); null כששניהם נשארים */
function loserOf(a: DnaRule, b: DnaRule, rank: Rank): DnaRule | null {
  const gap = rank(a.scope) - rank(b.scope);
  const earlier = a.updatedAt === b.updatedAt ? null : a.updatedAt < b.updatedAt ? a : b;
  if (a.conflictsWith === b.id || b.conflictsWith === a.id) {
    if (gap) return gap > 0 ? b : a;
    return earlier ?? (a.conflictsWith === b.id ? b : a);
  }
  const [ta, tb] = [toks(a.rule), toks(b.rule)];
  const o = overlap(ta, tb, false);
  const close = o.shared >= 2 && (o.jaccard >= JACCARD || (Math.max(o.inA, o.inB) >= CONTAINED && Math.min(ta.words.length, tb.words.length) >= 3));
  if (!close) return null;
  const opposite = !sameDirection(ta, tb);
  if (!gap) {
    // אותו היקף: סתירה ← המאוחר גובר; נוסח כמעט זהה ← נשאר החזק. כללים שמשלימים זה את זה נשארים שניהם
    if (opposite) return o.jaccard >= SAME_SCOPE ? earlier : null;
    return o.jaccard >= 0.9 ? (byStrength(a, b) < 0 ? b : a) : null;
  }
  const [narrow, wide] = gap > 0 ? [a, b] : [b, a];
  // חוק ברזל של הסטודיו לא נעקף על ידי סוג סרטון בלי שהבעלים קבע את זה
  if (opposite) return wide.strength === 'iron' && narrow.strength !== 'iron' && rank(narrow.scope) === 1 && !ownerMade(narrow) ? null : wide;
  return strengthRank(narrow) <= strengthRank(wide) || ownerMade(narrow) ? wide : null;
}

interface Scoped {
  rules: DnaRule[];
  rank: Rank;
}

/** הכללים הפעילים שחלים על הפרויקט, אחרי הכרעת ההתנגשויות (בכל השלבים: ההכרעה לא תלויה במה שביקשו) */
function scopedRules(ctx: Ctx, projectId: string): Scoped {
  const rank = rankFor(ctx, projectId);
  const all = listRules(ctx, 'active').filter((r) => rank(r.scope) >= 0);
  const byId = new Map(all.map((r) => [r.id, r]));
  const subjects = new Map<string, DnaRule[]>();
  const lost = new Set<string>();
  const settle = (a: DnaRule, b: DnaRule) => {
    const l = loserOf(a, b, rank);
    if (l) lost.add(l.id);
  };
  for (const r of all) {
    const other = r.conflictsWith ? byId.get(r.conflictsWith) : undefined;
    if (other) settle(r, other);
    // מתנגשים רק כללים על אותו נושא: אותו תחום או אותו שלב (כלל של לקוח מקבל לפעמים שם תחום אחר), ורק כשהנוסח קרוב
    const keys = [...new Set([`#${r.stage}`, plain(r.area).trim()].filter(Boolean))];
    const met = new Set<DnaRule>();
    for (const key of keys) {
      for (const s of subjects.get(key) ?? []) {
        if (met.has(s)) continue;
        met.add(s);
        settle(s, r);
      }
      subjects.set(key, [...(subjects.get(key) ?? []), r]);
    }
  }
  return { rules: all.filter((r) => !lost.has(r.id)), rank };
}

/** הכללים שחלים על הפרויקט בשלבים המבוקשים: ברזל ← חזק ← העדפה, ובתוך כל רמה לפי מספר הראיות */
export function rulesFor(ctx: Ctx, projectId: string, stages: readonly DnaStage[]): DnaRule[] {
  const want = new Set(stages);
  return scopedRules(ctx, projectId).rules.filter((r) => want.has(r.stage));
}

/** סדר הכניסה כשהמקום מוגבל: בתוך כל רמה קודם מה שנאמר על הפרויקט, הלקוח והסוג, ואז מה שחזר הכי הרבה */
function selected(s: Scoped, stages: readonly DnaStage[], also?: (r: DnaRule) => boolean): DnaRule[] {
  const want = new Set(stages);
  return s.rules
    .filter((r) => want.has(r.stage) || also?.(r))
    .sort((a, b) => strengthRank(a) - strengthRank(b) || s.rank(b.scope) - s.rank(a.scope) || byStrength(a, b));
}

/* ---------- הטקסט שנכנס לפרומפט ---------- */

const one = (s: string) => s.replace(/\s+/g, ' ').trim();

/** חיתוך בגבול פסקה, ואם אין — בגבול שורה או מילה */
function cutAt(text: string, max: number): string {
  const t = text.trim();
  if (t.length <= max) return t;
  const head = t.slice(0, Math.max(0, max));
  for (const sep of ['\n\n', '\n', '. ', ' ']) {
    const at = head.lastIndexOf(sep);
    if (at > max * 0.6) return head.slice(0, at + (sep === '. ' ? 1 : 0)).trim();
  }
  return head.trim();
}

const SECTION: Record<DnaStrength, string> = { iron: 'IRON', strong: 'STRONG', prefer: 'PREFERENCES' };

/** שורות שמצטברות עד התקציב; חלק חובה נכנס תמיד */
class Packer {
  used = 0;
  readonly lines = new Map<string, string>();
  private readonly sections = new Set<string>();
  constructor(
    private readonly max: number,
    private readonly sectionCost: (r: DnaRule) => [string, number] = () => ['', 0],
  ) {}
  put(r: DnaRule, text: string, limit = this.max): boolean {
    if (this.lines.has(r.id)) return true;
    const [name, extra] = this.sectionCost(r);
    const cost = text.length + 1 + (this.sections.has(name) ? 0 : extra);
    if (this.used + cost > limit) return false;
    this.sections.add(name);
    this.lines.set(r.id, text);
    this.used += cost;
    return true;
  }
  add(r: DnaRule, text: string, limit = this.max): boolean {
    const cur = this.lines.get(r.id);
    if (cur === undefined || !text || this.used + text.length > limit) return false;
    this.lines.set(r.id, cur + text);
    this.used += text.length;
    return true;
  }
  /** לפי הסדר עד הראשון שלא נכנס: מה שנשאר בחוץ הוא תמיד הזנב */
  fill(rules: DnaRule[], text: (r: DnaRule) => string, limit = this.max) {
    for (const r of rules) if (!this.put(r, text(r), limit)) break;
  }
}

interface Block {
  text: string;
  ids: Set<string>;
}

/**
 * בלוק ה-DNA: persona ואז הכללים. חוק ברזל נכנס תמיד (לכל היותר בלי ה"למה"); אחריו החזקים לפי הסדר;
 * העדפות רק אם נשאר מקום.
 */
function buildBlock(rules: DnaRule[], persona: string, max: number): Block {
  // בלי כללים לשלב אין שיקול דעת להוסיף: persona לבד לא נכנס
  if (!rules.length) return { text: '', ids: new Set() };
  const of =(s: DnaStrength) => rules.filter((r) => r.strength === s);
  const base = (r: DnaRule) => `- [${r.id}] ${one(r.rule)}`;
  const why = (r: DnaRule) => (r.why.trim() ? ` (${one(r.why)})` : '');
  const [iron, strong, prefer] = [of('iron'), of('strong'), of('prefer')];
  const p = new Packer(max, (r) => [r.strength, SECTION[r.strength].length + 3]);
  for (const r of iron) p.put(r, base(r), Infinity);
  const head = persona.trim() ? cutAt(persona, Math.max(600, Math.min(3000, max * 0.22, max - p.used - 2))) : '';
  p.used += head ? head.length + 2 : 0;
  // חלק מהמקום שמור ל"למה" של חוקי הברזל: זה שיקול הדעת, לא רק האיסור
  const reserve = Math.min(max * 0.15, iron.reduce((n, r) => n + why(r).length, 0));
  p.fill(strong, base, max - reserve);
  for (const r of [...iron, ...strong]) p.add(r, why(r));
  p.fill(strong, base);
  p.fill(prefer, (r) => base(r) + why(r));
  const part = (s: DnaStrength) => {
    const lines = of(s).flatMap((r) => p.lines.get(r.id) ?? []);
    return lines.length ? `${SECTION[s]}\n${lines.join('\n')}` : '';
  };
  return { text: [head, part('iron'), part('strong'), part('prefer')].filter(Boolean).join('\n\n'), ids: new Set(p.lines.keys()) };
}

/** שיקול הדעת של הבעלים לשלבים האלה, מוכן לפרומפט ('' כשאין כלום) */
export function dnaBlock(ctx: Ctx, projectId: string, stages: readonly DnaStage[], maxChars = 14_000): string {
  return buildBlock(selected(scopedRules(ctx, projectId), stages), getDoc(ctx, 'persona') ?? '', maxChars).text;
}

/** מה שבודקים: כל חוקי הברזל והחזקים, והעדפות רק אם כתוב איך בודקים אותן */
export function dnaChecks(ctx: Ctx, projectId: string, stages: readonly DnaStage[]): DnaCheck[] {
  return rulesFor(ctx, projectId, stages)
    .filter((r) => r.strength !== 'prefer' || r.check.trim())
    .map(({ id, stage, strength, rule, check, fix }) => ({ id, stage, strength, rule, check, fix }));
}

const CHECKLIST_HEAD =
  'STUDIO DNA CHECKLIST (rules are in Hebrew). Go through every line, look at the evidence in the work itself, and report each violation with its rule id in brackets. A broken IRON rule fails the work. A broken STRONG rule fails it unless the approved idea gives a real reason. PREFER is taste: report it as a warning only. What you could not verify is "unsure", never a pass.';

/** רשימת הבדיקה לסוכני QA וייצור. קצר מדי לכולם: ברזל תמיד, אחריו הבדיקות של הברזל, החזקים לפי הסדר, ובסוף התיקונים וההעדפות */
export function dnaChecklist(ctx: Ctx, projectId: string, stages: readonly DnaStage[], maxChars = 9_000): string {
  const rules = selected(scopedRules(ctx, projectId), stages).filter((r) => r.strength !== 'prefer' || r.check.trim());
  if (!rules.length) return '';
  const of = (s: DnaStrength) => rules.filter((r) => r.strength === s);
  const base = (r: DnaRule) => `[${r.id}] (${r.strength.toUpperCase()}) ${one(r.rule)}`;
  const check = (r: DnaRule) => (r.check.trim() ? ` — check: ${one(r.check)}` : '');
  const fix = (r: DnaRule) => (r.fix.trim() ? ` — fix: ${one(r.fix)}` : '');
  const room = maxChars - CHECKLIST_HEAD.length - 1;
  const p = new Packer(room);
  for (const r of of('iron')) p.put(r, base(r), Infinity);
  // שליש מהמקום שנשאר שמור לכללים החזקים, כדי שבדיקות ארוכות של הברזל לא ימחקו אותם
  const forStrong = of('strong').length ? Math.max(0, room - p.used) * 0.35 : 0;
  for (const r of of('iron')) p.add(r, check(r), room - forStrong);
  p.fill(of('strong'), (r) => base(r) + check(r));
  for (const r of [...of('iron'), ...of('strong')]) if (p.lines.get(r.id)?.endsWith(check(r))) p.add(r, fix(r));
  p.fill(of('prefer'), (r) => base(r) + check(r));
  return [CHECKLIST_HEAD, ...rules.flatMap((r) => p.lines.get(r.id) ?? [])].join('\n');
}

/* ---------- לקחים ותקציב ---------- */

/** לקחים שרק חוזרים על כלל יוצאים. הערה טרייה של הבעלים ולקח שהופך את הכיוון (חריג) נשארים */
function dropRepeats(lessons: string[], rules: string[]): string[] {
  if (!lessons.length || !rules.length) return lessons;
  const find = repeatFinder(rules);
  return lessons.filter((l) => l.startsWith(FRESH_NOTE) || find(l.replace(/^\[[^\]]*\]\s*/, '')) < 0);
}

/** הלקחים שלא חוזרים על כלל DNA שחל על הפרויקט */
export function lessonsBesideDna(ctx: Ctx, projectId: string, lessons: string[]): string[] {
  if (!lessons.length) return lessons;
  return dropRepeats(lessons, scopedRules(ctx, projectId).rules.map((r) => r.rule));
}

type Purpose = 'script' | 'storyboard';
const AREAS: Record<Purpose, LessonArea[]> = { script: ['script', 'audio', 'general'], storyboard: ['storyboard', 'image', 'motion', 'general'] };
/** תקרה אחת ל-DNA, לקחים וספר ההפקה יחד */
export const PROMPT_BUDGET: Record<Purpose, number> = { script: 22_000, storyboard: 26_000 };
const DNA_MAX: Record<Purpose, number> = { script: 14_000, storyboard: 16_000 };
const PLAYBOOK_FLOOR: Record<Purpose, number> = { script: 4_000, storyboard: 6_000 };
const LESSONS_FLOOR = 3_000;

const lessonsSize = (ls: string[]) => ls.reduce((n, l) => n + l.length + 3, 0);

/** כשאין מקום לכל הלקחים: הערות טריות, אחריהן של הלקוח, ואז הכלליים, מהחדש לישן. הסדר המקורי נשמר */
function trimLessons(lessons: string[], max: number): string[] {
  if (lessonsSize(lessons) <= max) return lessons;
  const rank = (l: string) => (l.startsWith(FRESH_NOTE) ? 0 : l.startsWith('[') ? 1 : 2);
  const keep = new Set<number>();
  let used = 0;
  for (const i of lessons.map((_, n) => n).sort((x, y) => rank(lessons[x]) - rank(lessons[y]) || y - x)) {
    const cost = lessonsSize([lessons[i]]);
    if (used + cost > max) continue;
    used += cost;
    keep.add(i);
  }
  return lessons.filter((_, i) => keep.has(i));
}

/** ספר ההפקה מתקצר מהסוף (הסקילים של הלקוח ובעלי העדיפות בהתחלה), בלי כותרת יתומה */
const trimPlaybook = (text: string, max: number) => (text.length <= max ? text : max < 200 ? '' : cutAt(text, max).replace(/\n*###[^\n]*$/, ''));

/**
 * התקציב, לפי סדר: כפילויות, ספר ההפקה (עד רצפה), זנב ההעדפות, לקחים (עד רצפה), ורק אז זנב הכללים החזקים.
 * חוקי הברזל לא יוצאים אף פעם.
 */
function fitPrompt(ctx: Ctx, projectId: string, purpose: Purpose): { dna: string; lessons: string[]; playbook: string } | null {
  const p = getProject(ctx.db, projectId);
  if (!p) return null;
  // הסטורי בורד נולד חוקי: חוקי הברזל של העריכה (אורך שוט, שוט חוזר) כבר בפנים
  const rules = selected(scopedRules(ctx, projectId), DNA_STAGES_FOR[purpose], purpose === 'storyboard' ? (r) => r.stage === 'edit' && r.strength === 'iron' : undefined);
  const persona = getDoc(ctx, 'persona') ?? '';
  const [max, dnaMax] = [PROMPT_BUDGET[purpose], DNA_MAX[purpose]];
  let block = buildBlock(rules, persona, dnaMax);
  if (!block.text) return null;
  const all = lessonsFor(ctx, p.clientName, AREAS[purpose]);
  const book = playbookFor(ctx, p.clientName, AREAS[purpose]);
  const floor = Math.min(book.length, PLAYBOOK_FLOOR[purpose]);
  // לקח יוצא רק אם הכלל שהוא חוזר עליו באמת נמצא בפרומפט הזה
  const beside = (b: Block) => dropRepeats(all, rules.filter((r) => b.ids.has(r.id)).map((r) => r.rule));
  /** המקום ל-DNA כשהלקחים בפנים וספר ההפקה ברצפה */
  const room = (ls: string[]) => Math.max(0, Math.min(dnaMax, max - lessonsSize(ls) - floor));
  let lessons = beside(block);
  if (block.text.length > room(lessons)) {
    // הכללים המחייבים לא נכנסים גם בלי ההעדפות: הלקחים מפנים מקום (עד הרצפה שלהם) לפני שכלל חזק יוצא
    const firm = buildBlock(
      rules.filter((r) => r.strength !== 'prefer'),
      persona,
      dnaMax,
    ).text.length;
    const lessonsMax = firm > room(lessons) ? Math.max(LESSONS_FLOOR, max - floor - firm) : Infinity;
    block = buildBlock(rules, persona, room(trimLessons(lessons, lessonsMax)));
    lessons = trimLessons(beside(block), Math.min(lessonsMax, Math.max(0, max - floor - block.text.length)));
  }
  // ספר ההפקה מקבל את מה שנשאר (ואם חוקי הברזל לבד עוברים את התקרה, גם מתחת לרצפה)
  const playbook = trimPlaybook(book, Math.max(0, max - block.text.length - lessonsSize(lessons)));
  return { dna: block.text, lessons, playbook };
}

/**
 * מה שנוסף להקשר הכתיבה: ה-DNA לשלב + ההחלטות שהבעלים ענה עליהן. כשיש DNA חוזרים גם הלקחים וספר ההפקה
 * אחרי התאמה לתקציב המשותף (הם מחליפים את אלה שבהקשר); בלי DNA שום דבר לא משתנה.
 */
export function dnaContext(ctx: Ctx, projectId: string, purpose: Purpose): { dna?: string; decisions?: string; lessons?: string[]; playbook?: string } {
  const decisions = decisionsText(ctx, projectId);
  return { ...(fitPrompt(ctx, projectId, purpose) ?? {}), ...(decisions ? { decisions } : {}) };
}

/** למסך: מה ייכנס לכל שלב בפרויקט הזה */
export function dnaPreview(ctx: Ctx, projectId: string) {
  const p = getProject(ctx.db, projectId);
  if (!p) throw new NotFoundError('פרויקט');
  const scoped = scopedRules(ctx, projectId);
  const persona = getDoc(ctx, 'persona') ?? '';
  const counts = (rules: DnaRule[]) => ({
    iron: rules.filter((r) => r.strength === 'iron').length,
    strong: rules.filter((r) => r.strength === 'strong').length,
    prefer: rules.filter((r) => r.strength === 'prefer').length,
  });
  const context = (purpose: Purpose) => {
    const f = fitPrompt(ctx, projectId, purpose);
    return { dna: f?.dna ?? '', chars: { dna: f?.dna.length ?? 0, lessons: f ? lessonsSize(f.lessons) : 0, playbook: f?.playbook.length ?? 0, max: PROMPT_BUDGET[purpose] } };
  };
  return {
    projectId,
    client: p.clientName,
    version: dnaVersion(ctx),
    genres: projectGenres(ctx, projectId),
    counts: counts(scoped.rules),
    stages: DNA_STAGES.map((stage) => {
      const rules = selected(scoped, [stage]);
      return { stage, label: DNA_STAGE_LABELS[stage], counts: counts(rules), block: rules.length ? buildBlock(rules, persona, 14_000).text : '' };
    }),
    context: { script: context('script'), storyboard: context('storyboard') },
  };
}
