/**
 * ההכרעה על תסריט (עובר / לא עובר / לא ידוע), הדוח שלה, וכיול הרף מול מה שבאמת אושר ומה שחזר לתיקון.
 * כאן לא כותבים תסריט: ממצא הופך לבקשת תיקון ל-ChatGPT בתהליך הקיים.
 */
import { QA_RUBRIC, JOB_LABELS, type Job, type JobType, type QaCriterion, type QualityIssue, type QualityReport, type ScriptVersion } from '@apos/shared';
import { AUTOPILOT_ACTOR, GateError, NotFoundError, type Ctx } from '../context.js';
import { json, parse } from '../db/db.js';
import { getJob, getProject, getScript, mapScript } from '../db/repo.js';
import type { JobHandler } from '../jobs/handlers.js';
import { ProviderError, type ScriptDraft } from '../providers/types.js';
import { enqueueJob } from '../workflow/queue.js';
import { judgeScript } from './creative.js';
import { reportsOf } from './quality-lookup.js';
import { artifactOf, saveQualityReport } from './quality.js';
import { fixCheck } from './script-fixcheck.js';
import {
  DEFAULT_MIN_QA,
  META_CALIBRATION,
  META_MIN_QA,
  MIN_QA_CEIL,
  MIN_QA_FLOOR,
  SCRIPT_CODE_RULES,
  evaluateScript,
  judgePromptHash,
  metaGet,
  scriptArtifact,
  scriptCodeIssues,
  scriptThreshold,
  validQa,
  type JudgedQa,
} from './script-gate.js';

/* ---------- מה ידוע על הגרסה ---------- */

function version(ctx: Ctx, id: string): ScriptVersion {
  const v = getScript(ctx.db, id);
  if (!v) throw new NotFoundError('גרסת תסריט');
  return v;
}

/** עריכה ידנית של הבעלים בתוך הגרסה */
const editedByOwner = (ctx: Ctx, v: ScriptVersion): boolean =>
  !!ctx.db.prepare("SELECT 1 FROM events WHERE project_id = ? AND type = 'script.version_updated' AND actor != ? AND json_extract(payload, '$.scriptVersionId') = ? LIMIT 1").get(v.projectId, AUTOPILOT_ACTOR, v.id);
const trusted = (ctx: Ctx, v: ScriptVersion) => v.source === 'manual' || editedByOwner(ctx, v);

/** דוח השופט כמו שנשמר בגרסה, כולל השדות שהסכמה המשותפת לא מכירה — ורק אם הוא שייך לטקסט הזה */
function storedQa(ctx: Ctx, v: ScriptVersion, artifact: string): JudgedQa | null {
  const row = ctx.db.prepare('SELECT content FROM script_versions WHERE id = ?').get(v.id) as { content: string } | undefined;
  const qa = parse<{ qa?: JudgedQa }>(row?.content, {})?.qa;
  if (!qa || typeof qa !== 'object') return null;
  if (qa.artifact) return qa.artifact === artifact ? qa : null;
  // דוחות ישנים בלי טביעת אצבע: רק טקסט של ChatGPT שאף אחד לא נגע בו מאז
  return (v.source === 'ai' || v.source === 'ai_revision') && !editedByOwner(ctx, v) ? qa : null;
}

const OWN = new Set(['script.unsupported', 'script.threshold', 'script.fix']);
/** דוח איכות שמור ← הצורה של השופט, כדי שרף חדש יחושב בלי לשפוט שוב */
function fromReport(r: QualityReport): JudgedQa {
  const judged = r.issues.filter((i) => i.source !== 'code');
  return {
    total: r.score ?? 0,
    passed: r.passed,
    scores: {},
    detectors: Object.fromEntries(judged.filter((i) => i.severity === 'warn' && i.ruleId && !OWN.has(i.ruleId)).map((i) => [i.ruleId!.startsWith('script.') ? i.ruleId!.replace(/^script\.detector\./, '') : `dna:${i.ruleId}`, { found: true, evidence: i.issue }])),
    critical: judged.filter((i) => i.severity === 'fail' && !OWN.has(i.ruleId ?? '')).map((i) => (i.ruleId === 'script.critical' || i.issue.startsWith('[') ? i.issue : `[${i.ruleId}] ${i.issue}`)),
    unsupportedClaims: judged.filter((i) => i.ruleId === 'script.unsupported').map((i) => i.issue),
    codeChecks: [],
    failStage: 'writing',
    fixes: judged.filter((i) => i.fix).map((i) => (i.ruleId && !i.ruleId.startsWith('script.') ? `[${i.ruleId}] ${i.fix}` : i.fix)),
    rounds: 1,
    needsOwner: false,
    judge: r.by,
    artifact: r.artifact,
    valid: r.score !== null,
    rulesChecked: r.rulesChecked.filter((x) => !(SCRIPT_CODE_RULES as readonly string[]).includes(x)),
  };
}

function judged(ctx: Ctx, v: ScriptVersion, artifact: string): { qa: JudgedQa | null; report: QualityReport | null } {
  const reports = reportsOf(ctx, v.projectId, 'script', artifact);
  // דוח על הגרסה עצמה (יכול לכלול בדיקת הערות) קודם לדוח על גרסה אחרת עם אותו טקסט
  const report = reports.find((r) => r.score !== null && r.subjectId === v.id) ?? reports.find((r) => r.score !== null) ?? null;
  const own = storedQa(ctx, v, artifact);
  if (report) return { qa: fromReport(report), report };
  return { qa: own ?? (reports[0] ? fromReport(reports[0]) : null), report: reports[0] ?? null };
}

/* ---------- ההכרעה ---------- */

export interface ScriptVerdict {
  verdict: 'pass' | 'fail' | 'unsure';
  score: number;
  critical: string[];
  codeIssues: QualityIssue[];
  threshold: number;
  report: QualityReport | null;
  /** הנוסח הזה נשפט בפועל */
  judged: boolean;
  unsupported: string[];
  fixes: string[];
  /** משפט אחד: למה */
  reason: string;
  /** בקשת התיקון לכותב ('' = אין מה לתקן) */
  rewriteNote: string;
}

/** ההכרעה על גרסה, מחושבת עכשיו ובלי לכתוב כלום */
export function scriptVerdict(ctx: Ctx, scriptVersionId: string): ScriptVerdict {
  const v = version(ctx, scriptVersionId);
  const artifact = scriptArtifact(v.content);
  const { qa, report } = judged(ctx, v, artifact);
  const codeIssues = scriptCodeIssues(ctx, v.projectId, v.content, { trusted: trusted(ctx, v), source: v.source });
  const threshold = scriptThreshold(ctx, v.projectId).value;
  const ev = evaluateScript(qa, codeIssues, threshold);
  const fixes = qa?.fixes ?? [];
  const must = [...ev.critical, ...ev.unsupported.map((u) => `להוריד טענה בלי בסיס: ${u}`), ...codeIssues.filter((i) => i.severity === 'fail').map((i) => `[${i.ruleId}] ${i.issue}. ${i.fix}`)];
  const detect = Object.values(qa?.detectors ?? {}).filter((d) => d.found && d.evidence).map((d) => d.evidence);
  const rewriteNote =
    ev.verdict !== 'fail'
      ? ''
      : [must.length ? `חובה לתקן:\n${must.map((x) => `- ${x}`).join('\n')}` : '', fixes.length || detect.length ? `לשפר:\n${[...new Set([...fixes, ...detect])].slice(0, 12).map((x) => `- ${x}`).join('\n')}` : '', must.length || fixes.length || detect.length ? '' : `${ev.reason}. לחזק את הסעיפים החלשים בדוח`]
          .filter(Boolean)
          .join('\n\n')
          .slice(0, 3500);
  return { verdict: ev.verdict, score: validQa(qa) ? qa!.total : 0, critical: ev.critical, codeIssues, threshold, report, judged: validQa(qa), unsupported: ev.unsupported, fixes, reason: ev.reason, rewriteNote };
}

const RULE_PREFIX = /^\[([^\]\s]{2,80})\]\s*/;

/** שומר את ההכרעה כדוח איכות (קשור לטקסט). אידמפוטנטי; null = אין שופט לגרסה הזאת */
export function saveScriptQuality(ctx: Ctx, scriptVersionId: string): QualityReport | null {
  const v = version(ctx, scriptVersionId);
  const artifact = scriptArtifact(v.content);
  const { qa } = judged(ctx, v, artifact);
  return qa ? store(ctx, v, artifact, qa, []) : null;
}

function store(ctx: Ctx, v: ScriptVersion, artifact: string, qa: JudgedQa, notes: QualityIssue[]): QualityReport {
  const codeIssues = scriptCodeIssues(ctx, v.projectId, v.content, { trusted: trusted(ctx, v), source: v.source });
  const threshold = scriptThreshold(ctx, v.projectId).value;
  const withNotes: JudgedQa = { ...qa, critical: [...qa.critical, ...notes.map(noteLine)] };
  const ev = evaluateScript(withNotes, codeIssues, threshold);
  const ok = validQa(qa);
  const issue = (ruleId: string, severity: QualityIssue['severity'], text: string, fix = ''): QualityIssue => ({ ruleId, severity, issue: text.slice(0, 500), fix: fix.slice(0, 500), source: 'llm', level: 'script' });
  const fixOf = new Map(qa.fixes.map((f) => [RULE_PREFIX.exec(f)?.[1] ?? '', f.replace(RULE_PREFIX, '')]));
  const noteText = new Set(notes.map(noteLine));
  const issues: QualityIssue[] = [
    ...codeIssues.filter((i) => i.severity === 'fail'),
    ...ev.critical.filter((c) => !noteText.has(c)).map((c) => {
      const id = RULE_PREFIX.exec(c)?.[1];
      return issue(id ?? 'script.critical', 'fail', id ? c.replace(RULE_PREFIX, '') : c, (id && fixOf.get(id)) || '');
    }),
    ...notes,
    ...ev.unsupported.map((c) => issue('script.unsupported', 'fail', c, 'להוריד את הטענה, או לאמת אותה באפיון')),
    ...(ok && ev.verdict === 'fail' && qa.total < threshold ? [issue('script.threshold', 'fail', `ציון ${qa.total}, הרף ${threshold}`)] : []),
    ...(Object.keys(QA_RUBRIC) as QaCriterion[])
      .filter((k) => qa.scores[k] && qa.scores[k].score < QA_RUBRIC[k].max * 0.7)
      .map((k) => issue(`script.rubric.${k}`, 'warn', `${QA_RUBRIC[k].label}: ${qa.scores[k].score}/${QA_RUBRIC[k].max}. ${qa.scores[k].evidence}`)),
    ...Object.entries(qa.detectors)
      .filter(([, d]) => d.found)
      .map(([k, d]) => (k.startsWith('dna:') ? issue(k.slice(4), 'warn', d.evidence, fixOf.get(k.slice(4)) ?? '') : issue(k.startsWith('script.') ? k : `script.detector.${k}`, 'warn', d.evidence))),
    ...qa.fixes.filter((f) => !RULE_PREFIX.test(f)).map((f) => issue('script.fix', 'warn', 'הצעת תיקון של השופט', f)),
    ...codeIssues.filter((i) => i.severity === 'warn'),
  ];
  const prev = reportsOf(ctx, v.projectId, 'script', artifact, v.id)[0];
  const score = ok ? qa.total : null;
  if (prev && prev.verdict === ev.verdict && prev.score === score && signature(prev.issues) === signature(issues)) return prev;
  return saveQualityReport(ctx, {
    projectId: v.projectId,
    subject: 'script',
    subjectId: v.id,
    passed: ev.verdict === 'pass',
    verdict: ev.verdict,
    artifact,
    rulesChecked: [...new Set([...(qa.rulesChecked ?? []), ...SCRIPT_CODE_RULES])],
    score,
    issues,
    summary: `תסריט v${v.label}: ${ev.reason}`,
    by: qa.judge || 'ChatGPT',
  });
}
/** רק מה שמשנה: כשלים והציון. ניסוח הערה לא יוצר דוח חדש */
const signature = (list: QualityIssue[]) => json(list.filter((i) => i.severity === 'fail').map((i) => [i.ruleId, i.issue]).sort());

/* ---------- שיפוט של גרסה שלא נשפטה (תיקון, גרסה ידנית) ---------- */

const QA_JOB = (): JobType => (('script.qa' in JOB_LABELS ? 'script.qa' : 'script.calibrate') as JobType);
const MAX_JUDGE = 4;
const RETRY_GAP_MS = 10 * 60_000;

/**
 * מבקש לשפוט את הגרסה. נשפטה כבר ולא ביקשו לבדוק הערות ← הדוח מיד.
 * notes + baseVersionId = גם לבדוק שהערות הבעלים באמת בוצעו מול הגרסה הקודמת.
 */
export function requestScriptQa(ctx: Ctx, scriptVersionId: string, opts: { notes?: string[]; baseVersionId?: string } = {}): { jobId: string | null; report: QualityReport | null } {
  const v = version(ctx, scriptVersionId);
  const artifact = scriptArtifact(v.content);
  const notes = (opts.notes ?? []).map((n) => n.trim()).filter(Boolean);
  const noteKey = notes.length ? artifactOf(opts.baseVersionId ?? '', ...notes) : '';
  const prefix = `script.qa:${v.id}:${artifact}:${judgePromptHash()}:${noteKey}:`;
  const past = ctx.db.prepare("SELECT id, status, finished_at FROM jobs WHERE project_id = ? AND substr(idempotency_key, 1, ?) = ? ORDER BY created_at DESC").all(v.projectId, prefix.length, prefix) as Array<{ id: string; status: string; finished_at: string | null }>;
  const open = past.find((j) => j.status === 'queued' || j.status === 'running');
  if (open) return { jobId: open.id, report: null };
  const own = judged(ctx, v, artifact);
  const checkedNotes = past.some((j) => j.status === 'succeeded');
  if (validQa(own.qa) && (!notes.length || checkedNotes)) return { jobId: null, report: saveScriptQuality(ctx, v.id) };
  const last = past[0]?.finished_at ? new Date(past[0].finished_at).getTime() : 0;
  if (past.length >= MAX_JUDGE || ctx.now().getTime() - last < RETRY_GAP_MS) return { jobId: null, report: own.report };
  const r = enqueueJob(ctx, {
    projectId: v.projectId,
    type: QA_JOB(),
    payload: { scriptVersionId: v.id, artifact, ...(notes.length ? { notes, baseVersionId: opts.baseVersionId ?? '' } : {}) },
    idempotencyKey: `${prefix}${past.length}`,
    actor: ctx.config.ownerName,
  });
  return { jobId: r.job.id, report: null };
}

interface QaRun {
  kind: 'script';
  versionId: string;
  artifact: string;
  qa: JudgedQa;
  notes: QualityIssue[];
}

async function runScriptQa(ctx: Ctx, job: Job): Promise<QaRun> {
  const v = version(ctx, String(job.payload.scriptVersionId ?? ''));
  if (v.projectId !== job.projectId) throw new GateError('הגרסה לא שייכת לפרויקט');
  const artifact = scriptArtifact(v.content);
  const qa = await judgeScript(ctx, v.projectId, v.content as ScriptDraft);
  const notes: QualityIssue[] = [];
  const asked = Array.isArray(job.payload.notes) ? job.payload.notes.map(String) : [];
  const base = job.payload.baseVersionId ? getScript(ctx.db, String(job.payload.baseVersionId)) : null;
  if (asked.length) {
    if (!base || base.projectId !== v.projectId) asked.forEach((n) => notes.push(noteIssue(n, 'אין גרסה קודמת להשוואה', true)));
    else {
      const r = await fixCheck(ctx, v.projectId, asked, base.content, v.content);
      for (const i of r.items) if (i.status !== 'done') notes.push(noteIssue(i.note, i.why, i.status === 'unclear'));
    }
  }
  return { kind: 'script', versionId: v.id, artifact, qa, notes };
}
const noteLine = (n: QualityIssue) => `[${n.ruleId}] ${n.issue}`;
const noteIssue = (note: string, why: string, unclear: boolean): QualityIssue => ({
  ruleId: 'owner-note',
  severity: 'fail',
  issue: `ההערה "${note.slice(0, 200)}" ${unclear ? 'לא ודאי שבוצעה' : 'לא בוצעה'}: ${why.slice(0, 200)}`,
  fix: note.slice(0, 480),
  source: 'llm',
  level: 'script',
});

function persistScriptQa(ctx: Ctx, r: QaRun): Record<string, unknown> {
  const v = getScript(ctx.db, r.versionId);
  // הטקסט השתנה בזמן השיפוט: הדוח לא אומר עליו כלום
  if (!v || scriptArtifact(v.content) !== r.artifact) return { skipped: true, reason: 'הטקסט השתנה בזמן הבדיקה' };
  const rep = store(ctx, v, r.artifact, r.qa, r.notes);
  // הדוח המלא (ציון לכל קריטריון עם ראיות) נשמר גם בגרסה, כדי שכל גרסה תציג QA קריאייטיבי כמו הטיוטה הראשונה.
  // דוח שכבר שמור לאותו טקסט (מסבבי הכתיבה) נשאר — הוא כולל את מספר הסבבים
  if (validQa(r.qa) && !validQa(storedQa(ctx, v, r.artifact))) {
    ctx.db.prepare("UPDATE script_versions SET content = json_set(content, '$.qa', json(?)) WHERE id = ?").run(json({ ...r.qa, rounds: 1, needsOwner: false, artifact: r.artifact }), v.id);
  }
  return { scriptVersionId: v.id, verdict: rep.verdict, score: rep.score, reportId: rep.id };
}

export interface ScriptQaStatus {
  /** done = יש דוח מלא בגרסה; running = ChatGPT בודק; failed = הבדיקה האחרונה נכשלה; none = לא נבדקה */
  state: 'done' | 'running' | 'failed' | 'none';
  jobId: string | null;
  error: string | null;
  /** ממתינה לבדיקה של גרסה אחרת באותו פרויקט */
  waiting?: boolean;
}

/** מצב ה-QA הקריאייטיבי של גרסה, לתצוגה. בלי לכתוב כלום */
export function scriptQaStatus(ctx: Ctx, scriptVersionId: string): ScriptQaStatus {
  const v = version(ctx, scriptVersionId);
  const artifact = scriptArtifact(v.content);
  if (validQa(storedQa(ctx, v, artifact))) return { state: 'done', jobId: null, error: null };
  const prefix = `script.qa:${v.id}:${artifact}:`;
  const last = ctx.db
    .prepare("SELECT id, status, last_error FROM jobs WHERE project_id = ? AND substr(idempotency_key, 1, ?) = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
    .get(v.projectId, prefix.length, prefix) as { id: string; status: string; last_error: string | null } | undefined;
  if (!last) return { state: 'none', jobId: null, error: null };
  if (last.status === 'queued' || last.status === 'running') return { state: 'running', jobId: last.id, error: null };
  if (last.status === 'failed' || last.status === 'cancelled') return { state: 'failed', jobId: last.id, error: last.last_error };
  return { state: 'none', jobId: last.id, error: null };
}

/** מבקש QA קריאייטיבי לגרסה (אידמפוטנטי: בדיקה שרצה או שכבר נשמרה לא נפתחת שוב) ומחזיר את המצב */
export function ensureScriptQa(ctx: Ctx, scriptVersionId: string, opts: { force?: boolean } = {}): ScriptQaStatus {
  const v = version(ctx, scriptVersionId);
  if (v.source === 'demo' || !v.content.scenes.some((s) => s.narration.trim() || s.onScreenText.trim())) return scriptQaStatus(ctx, v.id);
  const now = scriptQaStatus(ctx, v.id);
  if (now.state === 'done' || now.state === 'running') return now;
  // לא דרך requestScriptQa: שם דוח איכות קיים (בלי ציון לכל קריטריון) מספיק, וכאן צריך את הניתוח המלא
  const artifact = scriptArtifact(v.content);
  const prefix = `script.qa:${v.id}:${artifact}:${judgePromptHash()}::`;
  const past = ctx.db.prepare('SELECT finished_at FROM jobs WHERE project_id = ? AND substr(idempotency_key, 1, ?) = ? ORDER BY created_at DESC').all(v.projectId, prefix.length, prefix) as Array<{ finished_at: string | null }>;
  const last = past[0]?.finished_at ? new Date(past[0].finished_at).getTime() : 0;
  if (past.length >= MAX_JUDGE + (opts.force ? 4 : 0) || (!opts.force && ctx.now().getTime() - last < RETRY_GAP_MS)) return now;
  const r = enqueueJob(ctx, { projectId: v.projectId, type: QA_JOB(), payload: { scriptVersionId: v.id, artifact }, idempotencyKey: `${prefix}${past.length}`, actor: ctx.config.ownerName });
  // בדיקה אחת לפרויקט בכל פעם: הגרסה הזו ממתינה בתור, ובקשה חוזרת תשלח אותה כשהקודמת תסתיים
  if (!r.created && r.reason === 'already_active') return { state: 'running', jobId: r.job.id, error: null, waiting: true };
  return scriptQaStatus(ctx, v.id);
}

export const scriptQaHandler: JobHandler<QaRun> = { run: runScriptQa, persist: (ctx, _job, r) => persistScriptQa(ctx, r) };

/* ---------- כיול הרף ---------- */

const PER_SIDE = 20;
const PER_PROJECT = 6;
const MIN_APPROVED = 5;
const META_ITEMS = 'script_calibration_items';

interface Item {
  id: string;
  side: 'approved' | 'rejected';
  artifact: string;
  hash: string;
  valid: boolean;
  total: number;
  blockers: number;
  rules: string[];
}
export interface Calibration {
  threshold: number;
  approvedP20: number | null;
  rejectedP80: number | null;
  n: number;
  at: string;
  approved: number;
  rejected: number;
  invalid: number;
  /** הרף מפריד בין מה שאושר למה שחזר; false = השופט לא מבחין ביניהם, והרף רק לא חוסם תסריטים טובים */
  separates: boolean;
  approvedPass: number | null;
  rejectedPass: number | null;
  noisyRules: string[];
  promptHash: string;
  /** הרף נכתב; false = אין מספיק תסריטים שאושרו */
  written: boolean;
}

const metaSet = (ctx: Ctx, key: string, value: string) => ctx.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);

export function calibrationCandidates(ctx: Ctx): Array<{ version: ScriptVersion; side: Item['side'] }> {
  // הערות שהבעלים או הלקוח נתנו על גרסה = הגרסה חזרה לתיקון (גם כשהסטטוס נשאר טיוטה)
  const noted = new Set(
    (
      ctx.db
        .prepare(
          `SELECT DISTINCT json_extract(j.payload, '$.baseVersionId') AS id FROM jobs j
           WHERE j.type = 'script.revise' AND TRIM(COALESCE(json_extract(j.payload, '$.feedback'), '')) != ''
             AND NOT EXISTS (SELECT 1 FROM events e WHERE e.type = 'job.queued' AND e.actor = ? AND json_extract(e.payload, '$.jobId') = j.id)`,
        )
        .all(AUTOPILOT_ACTOR) as Array<{ id: string | null }>
    ).map((r) => r.id ?? ''),
  );
  const rows = ctx.db.prepare("SELECT * FROM script_versions WHERE deleted_at IS NULL AND source != 'demo' ORDER BY created_at DESC, rowid DESC").all() as Parameters<typeof mapScript>[0][];
  const seen = new Set<string>();
  const perProject = new Map<string, number>();
  const count = { approved: 0, rejected: 0 };
  const out: Array<{ version: ScriptVersion; side: Item['side'] }> = [];
  for (const row of rows) {
    const v = mapScript(row);
    const side: Item['side'] | null = v.status === 'client_approved' || v.status === 'internal_approved' ? 'approved' : v.status === 'changes_requested' || noted.has(v.id) ? 'rejected' : null;
    if (!side || count[side] >= PER_SIDE || !v.content.scenes.some((s) => s.narration.trim())) continue;
    const art = scriptArtifact(v.content);
    const key = `${v.projectId}:${side}`;
    if (seen.has(art) || (perProject.get(key) ?? 0) >= PER_PROJECT) continue;
    seen.add(art);
    perProject.set(key, (perProject.get(key) ?? 0) + 1);
    count[side]++;
    out.push({ version: v, side });
  }
  return out;
}

const percentile = (list: number[], p: number): number | null => {
  if (!list.length) return null;
  const s = [...list].sort((a, b) => a - b);
  const at = (s.length - 1) * p;
  const lo = Math.floor(at);
  return Math.round((s[lo] + (s[Math.ceil(at)] - s[lo]) * (at - lo)) * 10) / 10;
};

/** מקבץ תוצאות ← רף. פונקציה נקייה, כדי שאפשר לבדוק את ההחלטה בלי מודל */
export function calibrate(items: Array<Pick<Item, 'side' | 'valid' | 'total' | 'blockers' | 'rules'>>, at: string, promptHash: string): Calibration {
  const ok = items.filter((i) => i.valid);
  const side = (s: Item['side']) => ok.filter((i) => i.side === s);
  const [approved, rejected] = [side('approved'), side('rejected')];
  const approvedP20 = percentile(approved.map((i) => i.total), 0.2);
  const rejectedP80 = percentile(rejected.map((i) => i.total), 0.8);
  const written = approved.length >= MIN_APPROVED && approvedP20 !== null;
  const separates = written && rejectedP80 !== null && rejectedP80 < approvedP20;
  const raw = !written ? DEFAULT_MIN_QA : separates ? (approvedP20 + rejectedP80!) / 2 : approvedP20;
  const threshold = Math.max(MIN_QA_FLOOR, Math.min(MIN_QA_CEIL, Math.round(raw)));
  const hits = new Map<string, number>();
  for (const i of approved) for (const r of new Set(i.rules)) hits.set(r, (hits.get(r) ?? 0) + 1);
  const limit = Math.max(3, approved.length * 0.15);
  const noisyRules = [...hits].filter(([, n]) => n >= limit).map(([r]) => r);
  const rate = (l: typeof approved) => (l.length ? Math.round((l.filter((i) => i.total >= threshold && !i.blockers).length / l.length) * 100) / 100 : null);
  return { threshold, approvedP20, rejectedP80, n: ok.length, at, approved: approved.length, rejected: rejected.length, invalid: items.length - ok.length, separates, approvedPass: rate(approved), rejectedPass: rate(rejected), noisyRules, promptHash, written };
}

/** מתחיל כיול (פעם אחת; בזמן ריצה מחזיר את הריצה הקיימת) */
export function requestScriptCalibration(ctx: Ctx, projectId: string): { jobId: string } {
  if (!getProject(ctx.db, projectId)) throw new NotFoundError('פרויקט');
  const n = (ctx.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE type = 'script.calibrate'").get() as { n: number }).n;
  return { jobId: enqueueJob(ctx, { projectId, type: 'script.calibrate', idempotencyKey: `script.calibrate:${projectId}:${judgePromptHash()}:${n}`, actor: ctx.config.ownerName }).job.id };
}

const ruleIds = (qa: JudgedQa): string[] => [...qa.critical.map((c) => RULE_PREFIX.exec(c)?.[1] ?? ''), ...Object.keys(qa.detectors).filter((k) => k.startsWith('dna:')).map((k) => k.slice(4))].filter(Boolean);
/** תשובה פגומה של המודל נרשמת כלא תקינה; כל תקלה אחרת (גשר, מכסה, רשת) עוצרת וממשיכה מאותו מקום */
const badAnswer = (e: unknown) => e instanceof SyntaxError || (e instanceof ProviderError && /json|output|parse|schema|empty/i.test(e.code));

async function runCalibration(ctx: Ctx, job: Job): Promise<{ kind: 'calibration'; items: Item[]; hash: string }> {
  const hash = judgePromptHash();
  const cache = parse<Record<string, Item>>(metaGet(ctx, META_ITEMS), {});
  const items: Item[] = [];
  for (const { version: v, side } of calibrationCandidates(ctx)) {
    const artifact = scriptArtifact(v.content);
    const hit = cache[v.id];
    if (hit && hit.hash === hash && hit.artifact === artifact) {
      items.push({ ...hit, side });
      continue;
    }
    if (getJob(ctx.db, job.id)?.status !== 'running') throw new GateError('הכיול בוטל');
    const own = storedQa(ctx, v, artifact);
    let qa: JudgedQa | null = own?.promptHash === hash ? own : null;
    if (!qa) {
      try {
        qa = await judgeScript(ctx, v.projectId, v.content as ScriptDraft);
      } catch (e) {
        if (!badAnswer(e)) throw e;
      }
    }
    // הרף הוא לציון; החסמים נשמרים רק כדי לדעת כמה תסריטים שאושרו היו נחסמים, ובגלל איזה כלל
    const code = scriptCodeIssues(ctx, v.projectId, v.content, { trusted: trusted(ctx, v), source: v.source }).filter((i) => i.severity === 'fail');
    const ev = evaluateScript(qa, [], 0);
    const item: Item = { id: v.id, side, artifact, hash, valid: validQa(qa), total: qa?.total ?? 0, blockers: code.length + ev.critical.length + ev.unsupported.length, rules: [...(qa ? ruleIds(qa) : []), ...code.map((i) => i.ruleId ?? '')].filter(Boolean) };
    items.push(item);
    cache[v.id] = item;
    metaSet(ctx, META_ITEMS, json(cache));
  }
  return { kind: 'calibration', items, hash };
}

function persistCalibration(ctx: Ctx, r: { items: Item[]; hash: string }): Record<string, unknown> {
  const c = calibrate(r.items, ctx.now().toISOString(), r.hash);
  const { written, threshold } = c;
  metaSet(ctx, META_CALIBRATION, json(c));
  if (written) metaSet(ctx, META_MIN_QA, String(threshold));
  return { ...c };
}

type Run = QaRun | Awaited<ReturnType<typeof runCalibration>>;
/** הכיול; עם scriptVersionId — שיפוט של גרסה אחת באותו תור (עד שנרשם סוג משימה נפרד) */
export const scriptCalibrateHandler: JobHandler<Run> = {
  run: (ctx, job) => (job.payload.scriptVersionId ? runScriptQa(ctx, job) : runCalibration(ctx, job)),
  persist: (ctx, _job, r) => (r.kind === 'script' ? persistScriptQa(ctx, r) : persistCalibration(ctx, r)),
};
