/**
 * תוכנית העריכה (EDL) של פרויקט, ותור הרינדור של מנוע העריכה המקומי (tools/edit-engine על המחשב).
 * השרת לא מרנדר: הוא בונה את ה-EDL מהסטורי בורד ומתזמון הקריינות, שומר הרצה בתור, והעובד מושך, מדווח ומעלה.
 *
 * עריכה שמישהו שינה (אוהד בעורך, או Claude לפי ממצאי בדיקה) היא הבסיס לסבב הבא: מתזמנים אותה מחדש, לא בונים מאפס.
 * מה שאוהד שינה ננעל (clip.lock / שדות של הסרט), ואף אחד אחר לא יכול לשנות אותו.
 * ב-edit_runs.edl נשמר ה-EDL עם מפתח נוסף `_plan` (מאיפה הוא בא) — edlSchema מתעלם ממנו.
 */
import {
  brokenLocks,
  buildEdl,
  edlHash,
  edlSchema,
  edlSources,
  lintEdl,
  lockOwnerEdits,
  normalizeEdl,
  touchedFields,
  twinClip,
  type EditBase,
  type Edl,
  type EdlIssue,
} from '@apos/shared';
import { AUTOPILOT_ACTOR, GateError, NotFoundError, type Ctx } from '../context.js';
import { json, parse, tx, uid } from '../db/db.js';
import { getProject } from '../db/repo.js';
import { emit } from '../workflow/events.js';
import { setMediaQa } from '../workflow/production.js';
import { editInputs, type EditInputs } from './edit-inputs.js';
import { artifactOf } from './quality.js';
import { beat } from './worker-beats.js';

export type EditRunStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
export type EditSource = 'plan' | 'owner' | 'agent';

export interface EditRun {
  id: string;
  projectId: string;
  status: EditRunStatus;
  round: number;
  note: string;
  log: string;
  report: Record<string, unknown> | null;
  mediaId: string | null;
  error: string;
  requestedBy: string;
  requestedAt: string;
  startedAt: string | null;
  beatAt: string | null;
  finishedAt: string | null;
  edlHash: string;
  worker: string;
  /** ניסיון הרינדור (1 + כמה פעמים חזר לתור אחרי שהעובד נעלם) */
  attempt: number;
  autopilotRun: string | null;
  /** השלב שהמנוע דיווח (fetch / render / mix / qc …) ואחוז */
  stage: string;
  progress: number | null;
  /** מאיפה ה-EDL: plan = המתכנן, owner = אוהד ערך, agent = Claude תיקן */
  source: EditSource;
  /** הרינדור הסתיים אבל הבדיקה הטכנית של המנוע נכשלה (report.ok=false או ממצא fail): לא הצלחה */
  qcFailed: boolean;
  /** הממצאים הפוסלים של הבדיקה הטכנית */
  qcIssues: string[];
}

/** מאיפה ה-EDL, ומה צריך כדי לתזמן אותו מחדש בסבב הבא */
interface PlanMeta {
  source: EditSource;
  /** edited = יש בו החלטות ידניות (או שהוא תזמון מחדש של עריכה כזאת): הוא הבסיס לסבב הבא */
  lineage: 'fresh' | 'edited';
  by: string;
  known: string[];
  srcs: Record<string, string>;
  touched: string[];
}

export interface EditPlan {
  edl: Edl | null;
  issues: EdlIssue[];
  /** מה חסר כדי לערוך (עברית, שורה לכל דבר) */
  missing: string[];
  /** טביעת אצבע של מה שייכנס לעריכה: משתנה כשמשהו בפרויקט משתנה */
  sig: string;
  /** העריכה הקודמת שהתוכנית נשענת עליה */
  base: { runId: string; source: EditSource; touched: string[] } | null;
}

/** בלי דופק יותר מזה — העובד נעלם */
export const EDIT_LEASE_SEC = 180;
/** כמה פעמים רינדור חוזר לתור אחרי שהעובד נעלם (סה"כ 2 ניסיונות) */
const MAX_REQUEUE = 1;
const LOG_MAX = 20_000;

interface Row {
  id: string;
  project_id: string;
  status: EditRunStatus;
  round: number;
  edl: string;
  note: string;
  log: string;
  report: string | null;
  media_id: string | null;
  error: string;
  edl_hash: string;
  worker: string;
  requeued: number;
  autopilot_run: string | null;
  requested_by: string;
  requested_at: string;
  started_at: string | null;
  beat_at: string | null;
  finished_at: string | null;
}

const ts = (ctx: Ctx) => ctx.now().toISOString();
const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

function metaOf(r: Row): PlanMeta {
  const raw = parse<{ _plan?: unknown }>(r.edl, {})._plan;
  const m = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof PlanMeta, unknown>>;
  return {
    source: m.source === 'owner' || m.source === 'agent' ? m.source : 'plan',
    lineage: m.lineage === 'edited' ? 'edited' : 'fresh',
    by: typeof m.by === 'string' ? m.by : '',
    known: strings(m.known),
    srcs: m.srcs && typeof m.srcs === 'object' ? (Object.fromEntries(Object.entries(m.srcs).filter(([, v]) => typeof v === 'string')) as Record<string, string>) : {},
    touched: strings(m.touched),
  };
}

function edlOf(r: Row): Edl | null {
  const v = edlSchema.safeParse(parse<unknown>(r.edl, null));
  return v.success ? v.data : null;
}

/** הבדיקה הטכנית שהמנוע החזיר בסיום (exit 2 = status done עם ok=false וממצאים) */
export function editQc(report: Record<string, unknown> | null): { failed: boolean; issues: string[] } {
  const list = Array.isArray(report?.issues) ? (report!.issues as Array<{ severity?: unknown; message?: unknown; code?: unknown } | null>) : [];
  const fails = list.filter((i) => !!i && i.severity === 'fail');
  const issues = fails.map((i) => String(i!.message ?? i!.code ?? '').slice(0, 300)).filter(Boolean);
  return { failed: report?.ok === false || fails.length > 0, issues: issues.slice(0, 20) };
}

function view(r: Row): EditRun {
  const report = parse<Record<string, unknown> | null>(r.report, null);
  const progress = report?.progress as { stage?: unknown; pct?: unknown } | undefined;
  const qc = r.status === 'done' ? editQc(report) : { failed: false, issues: [] };
  return {
    id: r.id,
    projectId: r.project_id,
    status: r.status,
    round: r.round,
    note: r.note,
    log: r.log,
    report,
    mediaId: r.media_id,
    error: r.error,
    requestedBy: r.requested_by,
    requestedAt: r.requested_at,
    startedAt: r.started_at,
    beatAt: r.beat_at,
    finishedAt: r.finished_at,
    edlHash: r.edl_hash,
    worker: r.worker,
    attempt: r.requeued + 1,
    autopilotRun: r.autopilot_run,
    stage: typeof progress?.stage === 'string' ? progress.stage : '',
    progress: typeof progress?.pct === 'number' ? progress.pct : null,
    source: metaOf(r).source,
    qcFailed: qc.failed,
    qcIssues: qc.issues,
  };
}

const rowOf = (ctx: Ctx, rid: string) => ctx.db.prepare('SELECT * FROM edit_runs WHERE id = ?').get(rid) as Row | undefined;
const rowsOf = (ctx: Ctx, projectId: string) => ctx.db.prepare('SELECT * FROM edit_runs WHERE project_id = ? ORDER BY requested_at DESC, rowid DESC').all(projectId) as unknown as Row[];

function mustRun(ctx: Ctx, rid: string): Row {
  const r = rowOf(ctx, rid);
  if (!r) throw new NotFoundError('הרינדור');
  return r;
}

export function getEdit(ctx: Ctx, rid: string): (EditRun & { edl: Edl | null }) | null {
  const r = rowOf(ctx, rid);
  return r ? { ...view(r), edl: edlOf(r) } : null;
}
export function listEdits(ctx: Ctx, projectId: string): EditRun[] {
  return rowsOf(ctx, projectId).map(view);
}
export function lastEdit(ctx: Ctx, projectId: string): EditRun | null {
  const r = rowsOf(ctx, projectId)[0];
  return r ? view(r) : null;
}
/** הרינדור האחרון שהושלם ויש לו סרטון */
export function lastFinal(ctx: Ctx, projectId: string): EditRun | null {
  const r = rowsOf(ctx, projectId).find((x) => x.status === 'done' && x.media_id);
  return r ? view(r) : null;
}

/* ---------- התוכנית ---------- */

/** העריכה שהסבב הבא נשען עליה: ההרצה האחרונה, אם יש בה החלטות ידניות. הרצה שבוטלה נחשבת רק כשמישהו ערך אותה */
function baseRun(ctx: Ctx, projectId: string): { row: Row; meta: PlanMeta; edl: Edl } | null {
  for (const r of rowsOf(ctx, projectId)) {
    const meta = metaOf(r);
    if (r.status === 'cancelled' && meta.source === 'plan') continue;
    if (meta.lineage !== 'edited') return null;
    const edl = edlOf(r);
    return edl ? { row: r, meta, edl } : null;
  }
  return null;
}

function lintOpts(inp: EditInputs, edl: Edl) {
  const removed = new Set(inp.shotIds.filter((id) => !edl.clips.some((c) => c.shotId === id)));
  return {
    targetSec: inp.input.targetSec ?? null,
    needEndCard: inp.input.needEndCard ?? false,
    needVoice: !!inp.input.voice,
    needMusic: inp.input.needMusic ?? false,
    editZoom: inp.input.editZoom,
    durations: inp.input.durations,
    // שוט שהוצא ידנית מהעריכה לא נחשב חסר; כרטיס סיום שהמנוע בונה הוא לא קליפ
    shots: inp.input.shots.filter((s) => !(s.endCard && s.kind !== 'clip') && !removed.has(s.id)).map((s) => ({ id: s.id, number: s.number, narration: s.narration })),
  };
}

function plan(ctx: Ctx, projectId: string, opts: { fresh?: boolean } = {}): { plan: EditPlan; inputs: EditInputs; baseRow: Row | null } {
  if (!getProject(ctx.db, projectId)) throw new NotFoundError('פרויקט');
  const inputs = editInputs(ctx, projectId);
  const b = opts.fresh ? null : baseRun(ctx, projectId);
  const base: EditBase | null = b ? { edl: b.edl, known: b.meta.known, srcs: b.meta.srcs, touched: b.meta.touched, by: b.meta.by } : null;
  const built = inputs.input.shots.some((s) => s.src) ? buildEdl({ ...inputs.input, base, allowedSrc: inputs.allowed }) : { edl: null, issues: [] as EdlIssue[] };
  const issues = [...built.issues];
  // בלי תזמון למילים החיתוכים הם ניחוש: לא מרנדרים בשקט (אפשר לבחור לרנדר בכל זאת)
  if (inputs.noWords) {
    const msg = 'לקריינות אין תזמון למילים (בדיקת הקול לא רצה עליה): החיתוכים יהיו הערכה ולא על המילים';
    const i = issues.findIndex((x) => x.code === 'no_word_times');
    if (i >= 0) issues[i] = { ...issues[i]!, severity: 'fail', message: msg };
    else issues.push({ code: 'no_word_times', severity: 'fail', message: msg });
  }
  const unknown = built.edl ? built.edl.clips.filter((c) => c.kind !== 'still' && c.sourceSec === null && !inputs.input.durations?.[c.src]) : [];
  if (unknown.length) issues.push({ code: 'duration_unknown', severity: 'warn', message: `לא ידוע אורך הקליפ של ${unknown.map((c) => `שוט ${c.shotNumber}`).join(', ')}: מנוע העריכה יבדוק לפני הרינדור` });
  const fails = issues.filter((i) => i.severity === 'fail').map((i) => i.code);
  const sig = artifactOf(built.edl ? edlHash(built.edl) : 'none', ...inputs.missing, ...fails);
  return {
    plan: { edl: built.edl, issues, missing: inputs.missing, sig, base: b ? { runId: b.row.id, source: b.meta.source, touched: b.meta.touched } : null },
    inputs,
    baseRow: b?.row ?? null,
  };
}

/** מה ייערך עכשיו מנתוני הפרויקט (בלי לשמור כלום) */
export function editPlan(ctx: Ctx, projectId: string): EditPlan {
  return plan(ctx, projectId).plan;
}

/* ---------- EDL שנשלח מבחוץ ---------- */

export type EditActor = 'owner' | 'agent';

/** קבצים של פרויקט אחר / נתיב מקומי / תוצר שנכשל לא נכנסים לעריכה */
function foreignSources(edl: Edl, inputs: EditInputs): EdlIssue[] {
  return edlSources(edl)
    .filter((s) => !inputs.allowed.has(s.src))
    .map((s) => ({ code: 'foreign_source', severity: 'fail' as const, message: `${s.src.startsWith('file:') ? 'נתיב מקומי' : 'קובץ שלא שייך לפרויקט או שנכשל'} בעריכה: ${s.src.slice(0, 60)}` }));
}

/**
 * EDL ערוך ← מוכן לשמירה: עקבי (פריימים, עוגנים), מה שאוהד שינה ננעל, ומה שננעל לא שונה ע"י מישהו אחר.
 * fail בבדיקות = לא נשמר.
 */
export function checkSubmittedEdl(ctx: Ctx, projectId: string, raw: unknown, by: EditActor): { edl: Edl | null; issues: EdlIssue[]; meta: PlanMeta | null } {
  const { plan: p, inputs, baseRow } = plan(ctx, projectId);
  const parsed = edlSchema.safeParse(raw);
  if (!parsed.success) return { edl: null, meta: null, issues: parsed.error.issues.slice(0, 12).map((i) => ({ code: 'schema', severity: 'fail' as const, message: `EDL לא תקין: ${i.path.join('.')} ${i.message}` })) };
  // מה שהוצג: התוכנית של עכשיו והעריכה האחרונה ששמורה. רק מה ששונה מכולן הוא החלטה
  const shown = [p.edl, ...rowsOf(ctx, projectId).slice(0, 1).map(edlOf)].filter((e): e is Edl => !!e && e.fps === parsed.data.fps);
  let edl = normalizeEdl({ ...parsed.data, projectId }, shown);
  const issues: EdlIssue[] = [];
  if (by === 'owner') edl = lockOwnerEdits(edl, shown);
  else if (p.edl) {
    // Claude לא משנה מה שאוהד נעל, והנעילות נשארות גם כשהוא שלח EDL בלי השדה
    const ref = p.edl;
    issues.push(...brokenLocks(edl, ref));
    edl = { ...edl, clips: edl.clips.map((c, i) => ({ ...c, lock: [...new Set([...c.lock, ...(twinClip(c, i, edl.clips, ref.clips)?.lock ?? [])])] })) };
  }
  issues.push(...foreignSources(edl, inputs), ...lintEdl(edl, lintOpts(inputs, edl)));
  const prevTouched = baseRow ? metaOf(baseRow).touched : [];
  const touched = [...new Set([...prevTouched, ...(shown.length ? touchedFields(edl, shown) : [])])];
  return { edl, issues, meta: { source: by, lineage: 'edited', by, known: inputs.shotIds, srcs: inputs.srcs, touched } };
}

/** בדיקת EDL בלי לשמור (לעורך / ל-Claude לפני שליחה) */
export function lintSubmitted(ctx: Ctx, projectId: string, raw: unknown, by: EditActor) {
  const c = checkSubmittedEdl(ctx, projectId, raw, by);
  return { ok: !!c.edl && !c.issues.some((i) => i.severity === 'fail'), issues: c.issues, edl: c.edl, touched: c.meta?.touched ?? [] };
}

/* ---------- תור הרינדור ---------- */

export interface RequestEditInput {
  /** EDL שנערך (עורך / Claude). בלי — נבנה מהפרויקט */
  edl?: unknown;
  note?: string;
  /** owner = אוהד (מה ששינה ננעל); agent = Claude לפי ממצאים (לא נוגע בנעול); שם אחר = מי ביקש */
  by?: string;
  /** לרנדר למרות ממצא שפוסל בתוכנית (החלטה של הבעלים). לא חל על EDL שנשלח ולא על מה שחסר */
  force?: boolean;
  /** לבנות מאפס, בלי העריכה הקודמת שנערכה ידנית */
  fresh?: boolean;
}

/**
 * הרצה בתור הרינדור. אותו סרט (אותו hash) שכבר רונדר או ממתין לא מרונדר שוב — מוחזרת ההרצה הקיימת
 * (ו-EDL ערוך שנשלח שומר עליה את הנעילות שלו). הרצה ממתינה עם EDL אחר מבוטלת: הוחלפה.
 */
export function requestEdit(ctx: Ctx, projectId: string, input: RequestEditInput = {}): EditRun {
  const actor: EditActor = input.by === 'agent' ? 'agent' : 'owner';
  const requestedBy = input.by && input.by !== 'owner' && input.by !== 'agent' ? input.by.slice(0, 60) : ctx.auto ? AUTOPILOT_ACTOR : actor === 'agent' ? 'Claude' : ctx.config.ownerName;
  let edl: Edl;
  let meta: PlanMeta;
  if (input.edl !== undefined && input.edl !== null) {
    const c = checkSubmittedEdl(ctx, projectId, input.edl, actor);
    const fails = c.issues.filter((i) => i.severity === 'fail');
    if (!c.edl || fails.length) throw new GateError(`העריכה לא נשמרה: ${fails.slice(0, 4).map((i) => i.message).join(' · ')}`, 400, { code: 'lint', issues: fails });
    edl = c.edl;
    meta = c.meta!;
  } else {
    const { plan: p, inputs, baseRow } = plan(ctx, projectId, { fresh: input.fresh });
    if (p.missing.length) throw new GateError(`חסר חומר לעריכה: ${p.missing.slice(0, 6).join(' · ')}`, 409, { code: 'missing', missing: p.missing });
    const fails = p.issues.filter((i) => i.severity === 'fail');
    if (!p.edl) throw new GateError(fails[0]?.message ?? 'אין שוטים לעריכה', 409, { code: 'lint', issues: fails });
    if (fails.length && !input.force) throw new GateError(`תוכנית העריכה לא עומדת בכללים: ${fails.slice(0, 4).map((i) => i.message).join(' · ')}`, 409, { code: 'lint', issues: fails });
    edl = p.edl;
    const bm = baseRow ? metaOf(baseRow) : null;
    meta = { source: 'plan', lineage: bm ? 'edited' : 'fresh', by: bm?.by ?? '', known: inputs.shotIds, srcs: inputs.srcs, touched: bm?.touched ?? [] };
  }
  const hash = edlHash(edl);
  const note = (input.note ?? '').trim().slice(0, 2000);
  const stored = json({ ...edl, _plan: meta });
  return tx(ctx.db, () => {
    const rows = rowsOf(ctx, projectId);
    const same = rows.find((r) => r.edl_hash === hash && (r.status === 'queued' || r.status === 'running' || (r.status === 'done' && r.media_id)));
    if (same) {
      // אותו סרט כבר קיים: לא מרנדרים שוב. עריכה ידנית שלא שינתה את התמונה עדיין קובעת מה נעול
      if (meta.lineage === 'edited' && (meta.source !== 'plan' || metaOf(same).lineage !== 'edited')) ctx.db.prepare('UPDATE edit_runs SET edl = ? WHERE id = ?').run(stored, same.id);
      return view(rowOf(ctx, same.id)!);
    }
    for (const r of rows.filter((x) => x.status === 'queued' || x.status === 'running'))
      ctx.db.prepare("UPDATE edit_runs SET status = 'cancelled', error = ?, finished_at = ? WHERE id = ?").run('הוחלף בעריכה חדשה', ts(ctx), r.id);
    const round = Math.max(0, ...rows.map((r) => r.round)) + 1;
    const id = uid();
    ctx.db
      .prepare('INSERT INTO edit_runs (id, project_id, status, round, edl, note, edl_hash, requested_by, requested_at, autopilot_run) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, projectId, 'queued', round, stored, note, hash, requestedBy, ts(ctx), ctx.autoRun ?? null);
    emit(ctx, {
      projectId,
      type: 'edit.requested',
      actor: requestedBy,
      message: `עריכה נשלחה לרינדור (סבב ${round})${meta.source === 'owner' ? ' · עם השינויים הידניים' : meta.source === 'agent' ? ' · תיקון לפי הבדיקה' : ''}`,
      payload: { editRunId: id, round, edlHash: hash, source: meta.source },
    });
    return view(rowOf(ctx, id)!);
  });
}

/* ---------- העובד ---------- */

export interface EditJob {
  run: { id: string; projectId: string; round: number; edlHash: string; attempt: number };
  project: { id: string; name: string };
  edl: Edl;
  sources: Array<{ src: string; url: string; kind: 'video' | 'audio' | 'image'; bytes: number | null }>;
  leaseSec: number;
}

function sourceUrl(ctx: Ctx, src: string): { url: string; bytes: number | null } | null {
  const at = src.indexOf(':');
  const kind = src.slice(0, at);
  const id = src.slice(at + 1);
  if (kind === 'media') {
    const r = ctx.db.prepare('SELECT a.size AS size FROM media m JOIN assets a ON a.id = m.asset_id WHERE m.id = ?').get(id) as { size: number } | undefined;
    return r ? { url: `/api/media/${encodeURIComponent(id)}/file`, bytes: r.size } : null;
  }
  if (kind === 'asset') {
    const r = ctx.db.prepare('SELECT size FROM assets WHERE id = ?').get(id) as { size: number } | undefined;
    return r ? { url: `/api/assets/${encodeURIComponent(id)}/file`, bytes: r.size } : null;
  }
  return null;
}

/** null = ה-EDL השמור פגום או שחסר קובץ שהוא צריך */
function jobOf(ctx: Ctx, r: Row): EditJob | string {
  const edl = edlOf(r);
  if (!edl) return 'ה-EDL השמור פגום';
  const sources: EditJob['sources'] = [];
  for (const s of edlSources(edl)) {
    if (!s.needed) continue;
    const u = sourceUrl(ctx, s.src);
    if (!u) return `קובץ שהעריכה צריכה כבר לא קיים: ${s.src}`;
    sources.push({ src: s.src, kind: s.kind, ...u });
  }
  const project = getProject(ctx.db, r.project_id)!;
  return { run: { id: r.id, projectId: r.project_id, round: r.round, edlHash: r.edl_hash, attempt: r.requeued + 1 }, project: { id: project.id, name: project.name }, edl, sources, leaseSec: EDIT_LEASE_SEC };
}

/**
 * העובד מבקש עבודה: קודם הרצה שכבר שלו (הוא קם מחדש באמצעה — ממשיכים, לא מתחילים), אחרת הוותיקה בתור,
 * רק של פרויקט שההפקה שלו פעילה. התפיסה אטומית: שני עובדים לא מקבלים את אותה הרצה.
 */
export function nextEdit(ctx: Ctx, worker: string): EditJob | null {
  const name = worker.trim().slice(0, 60) || 'edit-worker';
  beat(ctx, 'edit', name);
  requeueStuckEdits(ctx);
  const at = ts(ctx);
  for (let tries = 0; tries < 5; tries++) {
    const mine = ctx.db.prepare("SELECT * FROM edit_runs WHERE status = 'running' AND worker = ? ORDER BY started_at LIMIT 1").get(name) as Row | undefined;
    let r = mine;
    if (!r) {
      const q = ctx.db
        .prepare("SELECT e.* FROM edit_runs e JOIN projects p ON p.id = e.project_id WHERE e.status = 'queued' AND p.pipeline_state = 'active' ORDER BY e.requested_at, e.rowid LIMIT 1")
        .get() as Row | undefined;
      if (!q) return null;
      const won = ctx.db.prepare("UPDATE edit_runs SET status = 'running', started_at = ?, beat_at = ?, worker = ? WHERE id = ? AND status = 'queued'").run(at, at, name, q.id);
      if (Number(won.changes) !== 1) continue;
      r = q;
    } else ctx.db.prepare('UPDATE edit_runs SET beat_at = ? WHERE id = ?').run(at, r.id);
    const job = jobOf(ctx, r);
    if (typeof job !== 'string') return job;
    failRun(ctx, r.id, job);
  }
  return null;
}

function failRun(ctx: Ctx, rid: string, error: string) {
  const r = rowOf(ctx, rid);
  if (!r || r.status === 'done' || r.status === 'cancelled') return;
  ctx.db.prepare("UPDATE edit_runs SET status = 'failed', error = ?, finished_at = ? WHERE id = ?").run(error.slice(0, 2000), ts(ctx), rid);
  emit(ctx, { projectId: r.project_id, type: 'edit.failed', actor: 'מנוע העריכה', message: `הרינדור נכשל: ${error.slice(0, 200)}`, payload: { editRunId: rid } });
}

export interface EditReport {
  status?: 'running' | 'done' | 'failed';
  stage?: string;
  progress?: number;
  log?: string;
  report?: unknown;
  error?: string;
  worker?: string;
}

/** דיווח של העובד (דופק / שלב / לוג / סיום). התשובה אומרת לו אם להמשיך: cancelled = לעצור */
export function reportEdit(ctx: Ctx, rid: string, body: EditReport): { status: EditRunStatus } {
  const worker = String(body.worker ?? '').trim().slice(0, 60);
  beat(ctx, 'edit', worker || 'edit-worker');
  return tx(ctx.db, () => {
    const r = mustRun(ctx, rid);
    if (r.status === 'cancelled' || r.status === 'done') return { status: r.status };
    // ההרצה חזרה לתור ועובד אחר לקח אותה: הישן עוצר
    if (worker && r.worker && r.worker !== worker && r.status === 'running') return { status: 'cancelled' as const };
    // נכשלה (למשל העובד נעלם פעמיים): רק סיום עם סרטון מחזיר אותה
    if (r.status === 'failed' && body.status !== 'done') return { status: r.status };
    const at = ts(ctx);
    const prev = parse<Record<string, unknown> | null>(r.report, null) ?? {};
    const next: Record<string, unknown> = { ...prev };
    if (body.report && typeof body.report === 'object' && !Array.isArray(body.report)) Object.assign(next, body.report as Record<string, unknown>, { progress: prev.progress });
    if (body.stage !== undefined || body.progress !== undefined) {
      const pct = typeof body.progress === 'number' && Number.isFinite(body.progress) ? Math.max(0, Math.min(100, body.progress)) : null;
      next.progress = { stage: String(body.stage ?? (prev.progress as { stage?: string } | undefined)?.stage ?? '').slice(0, 40), pct };
    }
    const log = body.log ? `${r.log}${r.log ? '\n' : ''}${String(body.log)}`.slice(-LOG_MAX) : r.log;
    // עובד שההרצה שלו חזרה לתור והמשיך לדווח: היא עדיין שלו
    const status: EditRunStatus = r.status === 'queued' ? 'running' : r.status;
    ctx.db
      .prepare("UPDATE edit_runs SET status = ?, beat_at = ?, worker = CASE WHEN ? <> '' THEN ? ELSE worker END, started_at = COALESCE(started_at, ?), report = ?, log = ? WHERE id = ?")
      .run(status, at, worker, worker, at, json(next), log, rid);
    if (body.status === 'failed') {
      failRun(ctx, rid, String(body.error ?? '').trim() || 'מנוע העריכה נכשל בלי פירוט');
      return { status: 'failed' as const };
    }
    if (body.status !== 'done') return { status };
    const cur = rowOf(ctx, rid)!;
    if (!cur.media_id) {
      failRun(ctx, rid, 'הרינדור הסתיים בלי שהסרטון הועלה');
      return { status: 'failed' as const };
    }
    ctx.db.prepare("UPDATE edit_runs SET status = 'done', error = '', finished_at = ? WHERE id = ?").run(at, rid);
    const qc = editQc(next);
    // בדיקה טכנית שנכשלה (exit 2 של המנוע): הריצה הסתיימה אבל זו לא הצלחה — הסרטון מסומן "לא עבר" ולא יאושר אוטומטית
    if (qc.failed) setMediaQa(ctx, cur.media_id, { verdict: 'fail', note: `בדיקת מנוע העריכה: ${qc.issues.slice(0, 4).join(' · ') || 'נכשלה'}`.slice(0, 500) });
    emit(ctx, { projectId: r.project_id, type: 'edit.done', actor: 'מנוע העריכה', message: `הרינדור הסתיים (סבב ${r.round})${qc.failed ? ' · הבדיקה הטכנית מצאה בעיות' : ''}`, payload: { editRunId: rid, mediaId: cur.media_id, qcFailed: qc.failed } });
    return { status: 'done' as const };
  });
}

/** הסרטון הסופי שהעובד העלה שייך להרצה */
export function linkEditMedia(ctx: Ctx, rid: string, mediaId: string) {
  ctx.db.prepare('UPDATE edit_runs SET media_id = ?, beat_at = ? WHERE id = ?').run(mediaId, ts(ctx), rid);
}

/** אפשר להעלות קבצים להרצה? (בוטלה = לא; העובד עוצר) */
export function editRunFor(ctx: Ctx, rid: string): EditRun {
  return view(mustRun(ctx, rid));
}

export function cancelEdit(ctx: Ctx, rid: string): EditRun {
  const r = mustRun(ctx, rid);
  if (r.status === 'queued' || r.status === 'running') ctx.db.prepare("UPDATE edit_runs SET status = 'cancelled', error = ?, finished_at = ? WHERE id = ?").run('בוטל', ts(ctx), rid);
  return view(rowOf(ctx, rid)!);
}

/** רינדור שהעובד הפסיק לדווח עליו (3 דקות): חוזר לתור פעם אחת, ואז נכשל בהודעה ברורה */
export function requeueStuckEdits(ctx: Ctx): number {
  const cutoff = new Date(ctx.now().getTime() - EDIT_LEASE_SEC * 1000).toISOString();
  const stuck = ctx.db.prepare("SELECT * FROM edit_runs WHERE status = 'running' AND COALESCE(beat_at, started_at, requested_at) < ?").all(cutoff) as unknown as Row[];
  for (const r of stuck) {
    if (r.requeued < MAX_REQUEUE) ctx.db.prepare("UPDATE edit_runs SET status = 'queued', requeued = requeued + 1, worker = '', started_at = NULL, beat_at = NULL WHERE id = ? AND status = 'running'").run(r.id);
    else failRun(ctx, r.id, `מנוע העריכה הפסיק לדווח באמצע הרינדור (${r.worker || 'עובד לא ידוע'}), גם בניסיון השני. צריך לבדוק שהמחשב דלוק ושהעובד רץ`);
  }
  return stuck.length;
}

/** מה שמסך העריכה צריך: התוכנית, ההרצות, והאחרונה שהושלמה */
export function editView(ctx: Ctx, projectId: string) {
  return { plan: editPlan(ctx, projectId), runs: listEdits(ctx, projectId).slice(0, 20), final: lastFinal(ctx, projectId) };
}
