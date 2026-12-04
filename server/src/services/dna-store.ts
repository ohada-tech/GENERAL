/**
 * מחסן ה-DNA: כללים, ראיות ומסמכים. הייבוא ממזג לפי מזהה ולא דורס את מה שהבעלים ערך או כיבה,
 * וכל שינוי בנוסח של כלל שומר את הנוסח הקודם בראיות.
 */
import {
  DNA_CHECK_HOW,
  DNA_DOC_KEYS,
  DNA_STAGES,
  DNA_STATUSES,
  DNA_STRENGTHS,
  dnaDefaultsSchema,
  dnaGenreSchema,
  dnaRuleInputSchema,
  pronunciationSchema,
  type DnaDefaults,
  type DnaDocKey,
  type DnaEvidence,
  type DnaGenre,
  type DnaOverview,
  type DnaRule,
  type DnaRuleInput,
  type DnaStatus,
  type Pronunciation,
} from '@apos/shared';
import { GateError, NotFoundError, type Ctx } from '../context.js';
import { json, parse, tx, uid } from '../db/db.js';
import { nameKey, plain } from './dna-text.js';
import { artifactOf } from './quality.js';

const mapRule = (r: any): DnaRule => ({
  id: r.id,
  stage: r.stage,
  area: r.area,
  scope: r.scope,
  strength: r.strength,
  rule: r.rule,
  why: r.why,
  evidence: r.evidence,
  evidenceCount: Number(r.evidence_count),
  check: r.check_text,
  checkHow: r.check_how,
  fix: r.fix,
  origin: r.origin,
  status: r.status,
  ownerEdited: !!r.owner_edited,
  conflictsWith: r.conflicts_with ?? null,
  version: Number(r.version),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/** חוק ברזל לפני חזק לפני העדפה, ובתוך כל רמה מה שחזר הכי הרבה */
export const strengthRank = (r: Pick<DnaRule, 'strength'>) => DNA_STRENGTHS.indexOf(r.strength);
export const byStrength = (a: DnaRule, b: DnaRule) => strengthRank(a) - strengthRank(b) || b.evidenceCount - a.evidenceCount || (a.id < b.id ? -1 : 1);

export const listRules = (ctx: Ctx, status?: DnaStatus): DnaRule[] =>
  (status ? ctx.db.prepare('SELECT * FROM dna_rules WHERE status = ?').all(status) : ctx.db.prepare('SELECT * FROM dna_rules').all()).map(mapRule).sort(byStrength);

export function getRule(ctx: Ctx, id: string): DnaRule | null {
  const r = ctx.db.prepare('SELECT * FROM dna_rules WHERE id = ?').get(id);
  return r ? mapRule(r) : null;
}

function mustRule(ctx: Ctx, id: string): DnaRule {
  const r = getRule(ctx, id);
  if (!r) throw new NotFoundError('הכלל');
  return r;
}

/** שם לקוח בהיקף מול שם הלקוח בפרויקט: בלי גרשיים, רישיות ורווחים; תוספת בסוגריים לא משנה */
export function sameClient(a: string, b: string): boolean {
  const keys = (s: string) => [nameKey(s), nameKey(s.replace(/\([^)]*\)/g, ' '))].filter(Boolean);
  const kb = new Set(keys(b));
  return keys(a).some((k) => kb.has(k));
}

export const sameScope = (a: string, b: string): boolean =>
  a === b || (a.startsWith('client:') && b.startsWith('client:') && sameClient(a.slice(7), b.slice(7)));

/* ---------- ראיות ---------- */

export function addEvidence(ctx: Ctx, ruleId: string, e: { text: string; projectId?: string | null; feedbackId?: string | null; at?: string }) {
  ctx.db
    .prepare('INSERT INTO dna_evidence (id, rule_id, project_id, feedback_id, text, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(uid(), ruleId, e.projectId ?? null, e.feedbackId ?? null, e.text, e.at ?? ctx.now().toISOString());
}

export function listEvidence(ctx: Ctx, ruleId: string): DnaEvidence[] {
  return (ctx.db.prepare('SELECT * FROM dna_evidence WHERE rule_id = ? ORDER BY created_at DESC, rowid DESC').all(ruleId) as any[]).map((e) => ({
    id: e.id,
    ruleId: e.rule_id,
    projectId: e.project_id ?? null,
    text: e.text,
    createdAt: e.created_at,
  }));
}

/** הנוסח הקודם של כלל שהשתנה נשמר בראיות שלו */
function keepOldText(ctx: Ctx, cur: DnaRule, next: Pick<DnaRule, 'rule' | 'why' | 'check' | 'fix'>) {
  if (cur.rule !== next.rule) addEvidence(ctx, cur.id, { text: `v${cur.version}: ${cur.rule}` });
  const rest = (['why', 'check', 'fix'] as const).filter((k) => cur[k] && cur[k] !== next[k]).map((k) => `${k}: ${cur[k]}`);
  if (rest.length) addEvidence(ctx, cur.id, { text: `v${cur.version} · ${rest.join(' · ')}` });
}

/* ---------- כתיבה ---------- */

type RuleBody = Omit<DnaRuleInput, 'status'>;
const TEXT_KEYS = ['rule', 'why', 'check', 'fix'] as const;
const BODY_KEYS = ['stage', 'area', 'scope', 'strength', ...TEXT_KEYS, 'checkHow', 'evidence', 'evidenceCount'] as const;

export function insertRule(ctx: Ctx, r: RuleBody & { status: DnaStatus; origin: DnaRule['origin']; ownerEdited?: boolean; conflictsWith?: string | null }) {
  const now = ctx.now().toISOString();
  ctx.db
    .prepare(
      `INSERT INTO dna_rules (id, stage, area, scope, strength, rule, why, evidence, evidence_count, check_text, check_how, fix, origin, status, owner_edited, conflicts_with, version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    )
    .run(r.id, r.stage, r.area, r.scope, r.strength, r.rule, r.why, r.evidence, r.evidenceCount, r.check, r.checkHow, r.fix, r.origin, r.status, r.ownerEdited ? 1 : 0, r.conflictsWith ?? null, now, now);
}

/** שומר כלל קיים. שינוי בנוסח מעלה גרסה ושומר את הקודם; ראיה נוספת בלבד לא משנה את תאריך הכלל */
export function saveRule(ctx: Ctx, cur: DnaRule, next: DnaRule): boolean {
  const diff = (keys: ReadonlyArray<keyof DnaRule>) => keys.some((k) => cur[k] !== next[k]);
  const text = diff(TEXT_KEYS);
  const defined = text || diff(['stage', 'area', 'scope', 'strength', 'checkHow', 'status', 'conflictsWith']);
  if (!defined && !diff(['evidence', 'evidenceCount', 'ownerEdited'])) return false;
  if (text) keepOldText(ctx, cur, next);
  ctx.db
    .prepare(
      `UPDATE dna_rules SET stage = ?, area = ?, scope = ?, strength = ?, rule = ?, why = ?, evidence = ?, evidence_count = ?, check_text = ?, check_how = ?, fix = ?,
         status = ?, owner_edited = ?, conflicts_with = ?, version = ?, updated_at = ? WHERE id = ?`,
    )
    .run(
      next.stage,
      next.area,
      next.scope,
      next.strength,
      next.rule,
      next.why,
      next.evidence,
      next.evidenceCount,
      next.check,
      next.checkHow,
      next.fix,
      next.status,
      next.ownerEdited ? 1 : 0,
      next.conflictsWith,
      cur.version + (text ? 1 : 0),
      defined ? ctx.now().toISOString() : cur.updatedAt,
      cur.id,
    );
  return true;
}

/** כלל שהבעלים כותב בעצמו: פעיל מיד, וייבוא לא ידרוס אותו */
export function createRule(ctx: Ctx, input: unknown): DnaRule {
  const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const r = dnaRuleInputSchema.parse({ ...raw, id: raw.id || `own.${String(raw.stage ?? 'x').replace(/[^a-z]/gi, '')}.${uid().slice(0, 8)}` });
  if (getRule(ctx, r.id)) throw new GateError('כבר יש כלל עם המזהה הזה');
  insertRule(ctx, { ...r, status: 'active', origin: 'owner', ownerEdited: true });
  return getRule(ctx, r.id)!;
}

const patchSchema = dnaRuleInputSchema.omit({ id: true }).partial();

export function updateRule(ctx: Ctx, id: string, patch: unknown): DnaRule {
  const cur = mustRule(ctx, id);
  const { status, ...rest } = patchSchema.parse(patch ?? {});
  return tx(ctx.db, () => {
    const body = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)) as Partial<RuleBody>;
    const next: DnaRule = { ...cur, ...body };
    if (BODY_KEYS.some((k) => next[k] !== cur[k])) saveRule(ctx, cur, { ...next, ownerEdited: true });
    return status && status !== cur.status ? setRuleStatus(ctx, id, status) : mustRule(ctx, id);
  });
}

/** הפעלה / כיבוי בידי הבעלים. מה שכובה לא חוזר לחיים בייבוא הבא */
export function setRuleStatus(ctx: Ctx, id: string, status: DnaStatus): DnaRule {
  if (!DNA_STATUSES.includes(status)) throw new GateError('סטטוס כלל לא מוכר', 400);
  const cur = mustRule(ctx, id);
  if (cur.status === 'candidate' && status === 'active') return confirmCandidate(ctx, id);
  saveRule(ctx, cur, { ...cur, status, ownerEdited: cur.ownerEdited || cur.status !== status });
  return mustRule(ctx, id);
}

/** הבעלים אישר מועמד. אם הוא סותר כלל באותו היקף, הכלל הישן נכבה; בהיקף צר יותר שניהם חיים והצר גובר במקום שלו */
export function confirmCandidate(ctx: Ctx, id: string): DnaRule {
  const cur = mustRule(ctx, id);
  if (cur.status === 'active') return cur;
  if (cur.status === 'off') throw new GateError('הכלל כבוי. אפשר להפעיל אותו מחדש');
  return tx(ctx.db, () => {
    saveRule(ctx, cur, { ...cur, status: 'active', ownerEdited: true });
    const old = cur.conflictsWith ? getRule(ctx, cur.conflictsWith) : null;
    if (old?.status === 'active' && sameScope(old.scope, cur.scope)) {
      saveRule(ctx, old, { ...old, status: 'off', ownerEdited: true });
      addEvidence(ctx, old.id, { text: `הוחלף בכלל ${cur.id}: ${cur.rule}` });
    }
    return mustRule(ctx, id);
  });
}

/** הלקוח שינה שם: הכללים שלו עוברים לשם החדש */
export function renameDnaClient(ctx: Ctx, from: string, to: string): number {
  const name = to.trim();
  if (!name || !nameKey(from)) return 0;
  const upd = ctx.db.prepare('UPDATE dna_rules SET scope = ? WHERE id = ?');
  const mine = (ctx.db.prepare("SELECT id, scope FROM dna_rules WHERE scope LIKE 'client:%'").all() as Array<{ id: string; scope: string }>).filter((r) => sameClient(r.scope.slice(7), from));
  for (const r of mine) upd.run(`client:${name}`, r.id);
  return mine.length;
}

/* ---------- מסמכים ---------- */

const isDocKey = (k: string): k is DnaDocKey => (DNA_DOC_KEYS as readonly string[]).includes(k);
/** סימון פנימי: הבעלים ערך את המסמך ידנית, וייבוא לא דורס אותו */
const ownerMark = (k: DnaDocKey) => `owner:${k}`;

const rawDoc = (ctx: Ctx, key: string): string | null => (ctx.db.prepare('SELECT content FROM dna_docs WHERE key = ?').get(key) as { content: string } | undefined)?.content ?? null;
const writeDoc = (ctx: Ctx, key: string, content: string) =>
  ctx.db
    .prepare('INSERT INTO dna_docs (key, content, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at')
    .run(key, content, ctx.now().toISOString());

export function getDoc(ctx: Ctx, key: string): string | null {
  if (!isDocKey(key)) throw new GateError('מסמך לא מוכר', 404);
  return rawDoc(ctx, key);
}

/** רשימת JSON: כל פריט נבדק לבד, והפגומים מדווחים ולא מפילים את השאר */
function listItems<T>(v: unknown, schema: { safeParse(x: unknown): { success: true; data: T } | { success: false; error: { issues: Array<{ message: string }> } } }, keyOf: (x: T) => string) {
  const items = new Map<string, T>();
  const bad: string[] = [];
  (Array.isArray(v) ? v : []).forEach((x, i) => {
    const r = schema.safeParse(x);
    if (!r.success) bad.push(`פריט ${i + 1}: ${r.error.issues[0]?.message ?? 'לא תקין'}`);
    else if (!items.has(keyOf(r.data))) items.set(keyOf(r.data), r.data);
  });
  return { items, bad };
}
const genreItems = (v: unknown) => listItems<DnaGenre>(v, dnaGenreSchema as any, (g) => g.id);
const sayItems = (v: unknown) => listItems<Pronunciation>(v, pronunciationSchema as any, (p) => plain(p.word));
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** מנתח מסמך JSON (טקסט או ערך). אם הוא פגום, error מסביר מה */
function jsonDoc(key: DnaDocKey, value: unknown): { value: unknown; bad: string[]; error?: string } {
  let v = value;
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v);
    } catch {
      return { value: null, bad: [], error: 'JSON לא תקין' };
    }
  }
  if (key === 'genres' || key === 'pronunciation') {
    if (!Array.isArray(v)) return { value: null, bad: [], error: 'צריך להיות רשימת JSON' };
    const { items, bad } = key === 'genres' ? genreItems(v) : sayItems(v);
    if (v.length && !items.size) return { value: null, bad, error: 'אין בו אף פריט תקין' };
    return { value: [...items.values()], bad };
  }
  if (!isObject(v)) return { value: null, bad: [], error: 'צריך להיות אובייקט JSON' };
  if (key === 'defaults') {
    const r = dnaDefaultsSchema.safeParse(v);
    return r.success ? { value: r.data, bad: [] } : { value: defaultsFrom(v), bad: [r.error.issues[0]?.message ?? 'ערך לא תקין'] };
  }
  return { value: v, bad: [] };
}
const isJsonDoc = (k: DnaDocKey) => k === 'genres' || k === 'pronunciation' || k === 'defaults' || k === 'edit';

/** עריכה ידנית של מסמך: פריט פגום נדחה (לא נשמר חצי מסמך), והמסמך מסומן כשל הבעלים */
export function putDoc(ctx: Ctx, key: string, content: unknown): string {
  if (!isDocKey(key)) throw new GateError('מסמך לא מוכר', 404);
  let text = String(content ?? '').trim();
  if (isJsonDoc(key) && (typeof content !== 'string' || text)) {
    const d = jsonDoc(key, content);
    if (d.error || d.bad.length) throw new GateError(`המסמך לא נשמר: ${[d.error, ...d.bad].filter(Boolean).join(' · ')}`, 400);
    text = typeof content === 'string' ? text : JSON.stringify(d.value, null, 2);
  } else if (typeof content !== 'string') throw new GateError('המסמך לא נשמר: צריך טקסט', 400);
  tx(ctx.db, () => {
    writeDoc(ctx, key, text);
    writeDoc(ctx, ownerMark(key), '1');
  });
  return text;
}

function importDoc(ctx: Ctx, key: DnaDocKey, value: unknown): { written: boolean; errors: string[] } {
  const owned = rawDoc(ctx, ownerMark(key)) !== null;
  const cur = rawDoc(ctx, key);
  let text: string;
  let errors: string[] = [];
  if (isJsonDoc(key)) {
    const d = jsonDoc(key, value);
    if (Array.isArray(d.value) && !d.value.length && cur) d.error = 'רשימה ריקה, הקיימת נשארה';
    errors = [...d.bad, ...(d.error ? [d.error] : [])].map((e) => `מסמך ${key}: ${e}`);
    if (d.error) return { written: false, errors };
    text = JSON.stringify(owned && cur ? mergeOwned(key, cur, d.value) : d.value, null, 2);
  } else {
    if (typeof value !== 'string' || !value.trim()) return { written: false, errors: [`מסמך ${key}: צריך טקסט`] };
    if (owned && cur?.trim()) return { written: false, errors };
    text = value.trim();
  }
  if (text === cur) return { written: false, errors };
  writeDoc(ctx, key, text);
  return { written: true, errors };
}

/** מסמך שהבעלים ערך: הערכים שלו נשארים, והייבוא רק מוסיף מה שחסר */
function mergeOwned(key: DnaDocKey, cur: string, incoming: unknown): unknown {
  const mine = parse<unknown>(cur, null);
  if (key === 'genres') return [...new Map([...genreItems(incoming).items, ...genreItems(mine).items]).values()];
  if (key === 'pronunciation') return [...new Map([...sayItems(incoming).items, ...sayItems(mine).items]).values()];
  if (!isObject(mine) || !isObject(incoming)) return incoming;
  if (key !== 'defaults') return { ...incoming, ...mine };
  const [a, b] = [defaultsFrom(incoming), defaultsFrom(mine)];
  return { policy: { ...a.policy, ...b.policy }, answers: { ...a.answers, ...b.answers } };
}

export const dnaGenres = (ctx: Ctx): DnaGenre[] => [...genreItems(parse<unknown>(rawDoc(ctx, 'genres'), [])).items.values()];

/** מילון ההגייה לקריינות */
export const pronunciations = (ctx: Ctx): Pronunciation[] => [...sayItems(parse<unknown>(rawDoc(ctx, 'pronunciation'), [])).items.values()];

/** מציל מה שתקין: תשובה שהיא מספר או כן/לא הופכת לטקסט, ומה שלא ברור נזרק */
function defaultsFrom(v: unknown): DnaDefaults {
  const o = isObject(v) ? v : {};
  const answers = isObject(o.answers) ? Object.entries(o.answers).filter(([, a]) => ['string', 'number', 'boolean'].includes(typeof a)) : [];
  return { policy: isObject(o.policy) ? o.policy : {}, answers: Object.fromEntries(answers.map(([k, a]) => [k, String(a)])) };
}

/** ברירות המחדל של הסטודיו לשאלות המקדימות */
export const dnaDefaults = (ctx: Ctx): DnaDefaults => defaultsFrom(parse<unknown>(rawDoc(ctx, 'defaults'), {}));

/** מדידות העריכה (מוזיקה, כתוביות, פיידים) */
export function dnaEdit(ctx: Ctx): Record<string, unknown> {
  const v = parse<unknown>(rawDoc(ctx, 'edit'), {});
  return isObject(v) ? v : {};
}

const docs = (ctx: Ctx): Array<{ key: string; content: string; updated_at: string }> =>
  (ctx.db.prepare('SELECT key, content, updated_at FROM dna_docs ORDER BY key').all() as Array<{ key: string; content: string; updated_at: string }>).filter((d) => isDocKey(d.key));

/** משתנה בכל שינוי של כלל או מסמך — למפתחות מטמון. מספר הראיות בפנים: הוא קובע מה נכנס לבלוק כשהמקום מוגבל */
export function dnaVersion(ctx: Ctx): string {
  const rules = ctx.db.prepare('SELECT id, stage, area, scope, strength, rule, why, check_text, check_how, fix, status, conflicts_with, evidence_count, version FROM dna_rules ORDER BY id').all();
  return artifactOf(json(rules), json(docs(ctx).map((d) => [d.key, d.content])));
}

export function listDna(ctx: Ctx): DnaOverview {
  const rules = listRules(ctx).sort((a, b) => DNA_STAGES.indexOf(a.stage) - DNA_STAGES.indexOf(b.stage));
  const mine = docs(ctx);
  const n = (status: DnaStatus) => rules.filter((r) => r.status === status).length;
  const dates = [...rules.map((r) => r.updatedAt), ...mine.map((d) => d.updated_at)].sort();
  return {
    rules,
    docs: Object.fromEntries(mine.map((d) => [d.key, d.content])),
    counts: { active: n('active'), candidate: n('candidate'), off: n('off'), iron: rules.filter((r) => r.status === 'active' && r.strength === 'iron').length },
    updatedAt: dates.at(-1) ?? null,
  };
}

/** גיבוי מלא, באותו מבנה שהייבוא מקבל */
export function exportDna(ctx: Ctx) {
  const { rules, docs: d } = listDna(ctx);
  return { version: 1 as const, exportedAt: ctx.now().toISOString(), rules, docs: d };
}

/* ---------- ייבוא ---------- */

export interface DnaImportResult {
  added: number;
  updated: number;
  /** נשארו כמו שהם: זהים לייבוא, או שהבעלים ערך אותם */
  kept: number;
  /** כבויים בידי הבעלים ונשארו כבויים */
  off: number;
  errors: string[];
  /** מסמכים שנכתבו */
  docs: DnaDocKey[];
}

const oneOf = <T extends string>(v: unknown, all: readonly T[], d: T): T => {
  const s = String(v ?? '').trim().toLowerCase();
  return (all as readonly string[]).includes(s) ? (s as T) : d;
};
/** טקסט בשורה אחת; רשימה מחוברת, אובייקט נזרק */
function line(v: unknown, max: number): string {
  const s = Array.isArray(v) ? v.filter((x) => typeof x === 'string').join(' · ') : ['string', 'number', 'boolean'].includes(typeof v) ? String(v) : '';
  return s.replace(/\s+/g, ' ').trim().slice(0, max).trim();
}

/** שורה מהקובץ לכלל: ערך לא מוכר נופל לברירת מחדל, טקסט ארוך נחתך; מזהה, שלב, היקף וכלל חייבים להיות תקינים */
function tolerant(raw: Record<string, unknown>) {
  const n = Math.round(Number(raw.evidenceCount ?? 1));
  return dnaRuleInputSchema.safeParse({
    id: raw.id,
    stage: typeof raw.stage === 'string' ? raw.stage.trim().toLowerCase() : raw.stage,
    area: line(raw.area, 60),
    scope: raw.scope === undefined || raw.scope === null || raw.scope === '' ? 'studio' : raw.scope,
    strength: oneOf(raw.strength, DNA_STRENGTHS, 'prefer'),
    rule: typeof raw.rule === 'string' ? raw.rule.replace(/\s+/g, ' ') : raw.rule,
    why: line(raw.why, 600),
    evidence: line(raw.evidence, 1200),
    evidenceCount: Number.isFinite(n) ? Math.min(999, Math.max(0, n)) : 1,
    check: line(raw.check, 500),
    checkHow: oneOf(raw.checkHow, DNA_CHECK_HOW, 'text'),
    fix: line(raw.fix, 500),
    status: oneOf<DnaStatus | ''>(raw.status, DNA_STATUSES, '') || undefined,
  });
}

/** ראיה חדשה מצטרפת לקיימת (בלי לחזור עליה ובלי לחרוג מהאורך) */
const growEvidence = (cur: string, add: string) => (!add || cur.includes(add) ? cur : !cur ? add : cur.length + add.length + 3 > 1200 ? cur : `${cur} · ${add}`);

/**
 * ייבוא סט כללים ומסמכים: מיזוג לפי מזהה, בטרנזקציה אחת. כלל פגום מדווח ולא מפיל את השאר.
 * מה שהבעלים ערך לא נדרס (רק הראיות שלו גדלות), ומה שהבעלים כיבה נשאר כבוי. ייבוא חוזר של אותו קובץ לא משנה כלום.
 */
export function importDna(ctx: Ctx, input: unknown): DnaImportResult {
  const body = isObject(input) ? input : {};
  if (body.rules === undefined && body.docs === undefined) throw new GateError('קובץ הייבוא ריק: צריך rules או docs', 400);
  if (body.version !== undefined && body.version !== 1) throw new GateError('גרסת קובץ לא מוכרת (צריך version 1)', 400);
  const out: DnaImportResult = { added: 0, updated: 0, kept: 0, off: 0, errors: [], docs: [] };
  if (body.rules !== undefined && !Array.isArray(body.rules)) out.errors.push('rules צריך להיות רשימה');
  if (body.docs !== undefined && !isObject(body.docs)) out.errors.push('docs צריך להיות אובייקט');
  tx(ctx.db, () => {
    const have = new Map(listRules(ctx).map((r) => [r.id, r]));
    const seen = new Set<string>();
    (Array.isArray(body.rules) ? body.rules : []).forEach((raw: unknown, i) => {
      const o = isObject(raw) ? raw : {};
      const fail = (why: string) => out.errors.push(`כלל ${i + 1}${typeof o.id === 'string' && o.id ? ` (${o.id.slice(0, 80)})` : ''}: ${why}`);
      const p = tolerant(o);
      if (!p.success) return void fail(p.error.issues.map((x) => `${x.path.join('.') || 'כלל'}: ${x.message}`).join(' · '));
      const r = p.data;
      if (seen.has(r.id)) return void fail('מזהה שכבר הופיע בקובץ');
      seen.add(r.id);
      const cur = have.get(r.id);
      if (!cur) {
        // גיבוי ששוחזר שומר על המקור ועל מה שהבעלים קבע
        const origin = oneOf(o.origin, ['review', 'feedback', 'owner'] as const, 'review');
        insertRule(ctx, { ...r, status: r.status ?? 'active', origin, ownerEdited: o.ownerEdited === true, conflictsWith: typeof o.conflictsWith === 'string' && o.conflictsWith ? o.conflictsWith : null });
        out.added++;
        return;
      }
      const evidenceCount = Math.max(cur.evidenceCount, r.evidenceCount);
      if (cur.ownerEdited) {
        saveRule(ctx, cur, { ...cur, evidence: growEvidence(cur.evidence, r.evidence), evidenceCount });
        if (cur.status === 'off') out.off++;
        else out.kept++;
        return;
      }
      const next: DnaRule = {
        ...cur,
        stage: r.stage,
        scope: r.scope,
        strength: r.strength,
        rule: r.rule,
        checkHow: r.checkHow,
        area: r.area || cur.area,
        why: r.why || cur.why,
        check: r.check || cur.check,
        fix: r.fix || cur.fix,
        evidence: r.evidence || cur.evidence,
        evidenceCount,
        // מועמד שנלמד מהערה נכנס לתוקף רק באישור או בהישנות, לא דרך קובץ
        status: cur.status === 'candidate' ? cur.status : (r.status ?? cur.status),
      };
      if (saveRule(ctx, cur, next)) out.updated++;
      else out.kept++;
    });
    for (const [key, value] of Object.entries(isObject(body.docs) ? body.docs : {})) {
      if (!isDocKey(key)) {
        out.errors.push(`מסמך לא מוכר: ${key.slice(0, 40)}`);
        continue;
      }
      const d = importDoc(ctx, key, value);
      out.errors.push(...d.errors);
      if (d.written) out.docs.push(key);
    }
  });
  return out;
}
