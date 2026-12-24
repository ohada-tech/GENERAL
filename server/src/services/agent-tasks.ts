/**
 * Claude כמנוע מאחורי הקלעים: כפתור במערכת יוצר משימה עם כל ההקשר, ועובד מקומי במחשב של אוהד
 * (~/.apos/agent-worker.cjs) מריץ אותה ב-Claude Code (מנוי Max, עם Chrome והסקילים שלו) ומחזיר תוצאה למסך.
 * סוגי משימות קבועים — ההוראות נבנות ב-agent-prompts.ts, לא נכתבות בצ'אט.
 *
 * "הסתיים" של העובד הוא לא "נוצר": השרת סופר בעצמו מה באמת הגיע למערכת מאז שהמשימה התחילה (produced מול expected),
 * והדוח של Claude (שורת RESULT_JSON בסוף התשובה) יכול רק להוריד את המספר. outcome נגזר מזה.
 * חכירה: כל דיווח של העובד הוא סימן חיים (beat_at); 20 דקות שקט ← חוזרת לתור פעם אחת, ואז נכשלת.
 */
import { VIDEO_MODELS, hfVideoRes, isFaceShot, isVideoRes, videoModel, videoModelForShot, videoResLabel } from '@apos/shared';
import type { Ctx } from '../context.js';
import { AUTOPILOT_ACTOR, GateError, NotFoundError } from '../context.js';
import { json, parse, tx, uid } from '../db/db.js';
import { currentStoryboard, getMedia, getProject, listShots } from '../db/repo.js';
import { emit } from '../workflow/events.js';
import { externalRequests, latestMedia } from '../workflow/production.js';
import {
  AGENT_KINDS,
  BLOCK_CODES,
  KIND_STAGE,
  STAGE_HE,
  buildAgentPrompt,
  newShotIds,
  parseAgentResult,
  restartNote,
  type AgentKind,
  type AgentStage,
  type AnimPlanItem,
} from './agent-prompts.js';
import { dnaChecks } from './dna.js';
import { artifactOf, cleanIssue, saveQualityReport } from './quality.js';
import { beat } from './worker-beats.js';
import { needsOwner, resolveAttention } from './attention.js';

export { AGENT_KINDS, type AgentKind, type AgentStage, type AnimPlanItem };

export type AgentOutcome = 'active' | 'done' | 'partial' | 'blocked' | 'failed' | 'cancelled';
export interface AgentBlock {
  code: string;
  detail: string;
}

export interface AgentTask {
  id: string;
  projectId: string;
  kind: AgentKind;
  stage: AgentStage;
  scope: 'pilot' | 'all';
  title: string;
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
  log: string;
  result: string;
  requestedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** מי ביקש, ובשם איזו הרצת טייס (null = לחיצה) */
  requestedBy: string;
  autopilotRun: string | null;
  /** הקלט של המשימה (mediaId, round, issues…) */
  input: Record<string, unknown>;
  /** RESULT_JSON של Claude ({} כשלא הגיע או שהיה פגום) */
  data: Record<string, unknown>;
  beatAt: string | null;
  requeued: number;
  /** כמה באמת הגיע למערכת מאז שהמשימה התחילה, מתוך כמה שביקשו (null = לא נספר בסוג הזה) */
  produced: number | null;
  expected: number | null;
  blockedBy: AgentBlock[];
  outcome: AgentOutcome;
}

type Row = {
  id: string;
  project_id: string;
  kind: AgentKind;
  stage: AgentStage;
  scope: 'pilot' | 'all';
  title: string;
  prompt: string;
  status: AgentTask['status'];
  log: string;
  result: string;
  requested_at: string;
  started_at: string | null;
  finished_at: string | null;
  shot_ids?: string | null;
  preview?: number;
  note?: string;
  data?: string | null;
  requested_by?: string;
  input?: string | null;
  beat_at?: string | null;
  requeued?: number;
  autopilot_run?: string | null;
};

const ts = (ctx: Ctx) => ctx.now().toISOString();
const rowOf = (ctx: Ctx, id: string) => ctx.db.prepare('SELECT * FROM agent_tasks WHERE id = ?').get(id) as Row | undefined;
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null);

/* ---------- כמה באמת נוצר ---------- */

/** סוגים שהתוצאה שלהם היא הדוח עצמו: בלי RESULT_JSON תקין אין מה להמשיך ממנו */
const NEEDS_DATA: Partial<Record<AgentKind, (d: Record<string, unknown>) => boolean>> = {
  final_qa: (d) => typeof d.passed === 'boolean',
  flight: (d) => Array.isArray(d.checks),
  edit_fix: (d) => Array.isArray(d.changes) || Array.isArray(d.unfixable),
  look: (d) => Array.isArray(d.characters) || Array.isArray(d.shotsCovered) || !!d.product,
};

/** הבדיקה האוטומטית של טייקים חדשים (auto-qa.ts) */
export const AUTO_QA_BY = 'QA אוטומטי';

const FLIGHT_CODE: Record<string, string> = { chrome: 'chrome_offline', higgsfield: 'not_logged_in', unlimited: 'no_unlimited', chatgpt: 'not_logged_in', disk: 'disk' };

/** מה עצר את המשימה. בבדיקת המוכנות — גם בדיקה שנכשלה, אם Claude לא רשם אותה */
function blocksOf(kind: AgentKind, data: Record<string, unknown>): AgentBlock[] {
  const out = (Array.isArray(data.blockedBy) ? data.blockedBy : [])
    .map(obj)
    .map((b) => ({ code: (BLOCK_CODES as readonly string[]).includes(String(b.code)) ? String(b.code) : 'other', detail: String(b.detail ?? '').trim().slice(0, 300) }))
    .slice(0, 10);
  if (kind === 'flight' && !out.length)
    for (const c of (Array.isArray(data.checks) ? data.checks : []).map(obj))
      if (c.ok === false && c.id !== 'elevenlabs') out.push({ code: FLIGHT_CODE[String(c.id)] ?? 'other', detail: `${String(c.id ?? '')}: ${String(c.detail ?? '')}`.slice(0, 300) });
  return out;
}

/** מה Claude אמר שעשה — יכול רק להוריד את הספירה של השרת */
function said(kind: AgentKind, d: Record<string, unknown>): number | null {
  if (kind === 'realism') return Array.isArray(d.judged) ? d.judged.length : null;
  if (kind === 'qa') {
    const parts = [d.passed, d.failed, d.unsure].map(num).filter((n): n is number => n !== null);
    if (parts.length) return parts.reduce((a, b) => a + b, 0);
    return Array.isArray(d.judged) ? d.judged.length : null;
  }
  if (Array.isArray(d.produced)) return d.produced.length;
  return num(d.produced);
}

/** מה השרת רואה במערכת מאז שהמשימה התחילה, על המטרות שנקבעו בבקשה */
function serverCount(ctx: Ctx, r: Row, input: Record<string, unknown>): { produced: number | null; expected: number | null } {
  const targets = Array.isArray(input._targets) ? (input._targets as unknown[]).map(String) : null;
  const expected = num(input._expected);
  if (!targets || expected === null) return { produced: null, expected: null };
  if (!r.started_at) return { produced: 0, expected };
  // מה שהגיע אחרי שהמשימה נסגרה הוא לא שלה
  const since = r.started_at;
  const until = r.finished_at ?? '9999';
  if (r.kind === 'qa' || r.kind === 'realism') {
    const path = r.kind === 'qa' ? '$.qa.at' : '$.realism.at';
    const judged = targets.filter((id) => {
      const m = ctx.db.prepare('SELECT json_extract(params, ?) AS at FROM media WHERE id = ?').get(path, id) as { at: string | null } | undefined;
      return !!m?.at && m.at >= since && m.at <= until;
    });
    return { produced: judged.length, expected };
  }
  const kind = r.kind === 'motion' || r.stage === 'animation' ? 'clip' : 'frame';
  const per = Math.max(1, num(input._variants) ?? 1);
  let produced = 0;
  for (const shotId of targets) {
    const n = ctx.db
      .prepare(
        `SELECT COUNT(*) AS n FROM media WHERE project_id = ? AND shot_id = ? AND kind = ? AND status != 'failed' AND created_at >= ? AND created_at <= ?
           AND COALESCE(json_extract(params, '$.source'), '') != 'manual'`,
      )
      .get(r.project_id, shotId, kind, since, until) as { n: number };
    produced += Math.min(per, Number(n.n));
  }
  return { produced, expected };
}

function map(ctx: Ctx, r: Row): AgentTask {
  const input = obj(parse<unknown>(r.input ?? null, {}));
  const data = obj(parse<unknown>(r.data ?? null, {}));
  const finished = r.status === 'done' || r.status === 'failed';
  const blockedBy = finished ? blocksOf(r.kind, data) : [];
  const c = serverCount(ctx, r, input);
  const claim = finished && r.data ? said(r.kind, data) : null;
  const produced = c.produced === null ? null : claim === null ? c.produced : Math.min(c.produced, claim);
  const expected = c.expected ?? (r.data ? num(data.expected) : null);
  const valid = NEEDS_DATA[r.kind];
  const outcome: AgentOutcome =
    r.status === 'queued' || r.status === 'running'
      ? 'active'
      : r.status === 'cancelled'
        ? 'cancelled'
        : blockedBy.length
          ? 'blocked'
          : r.status === 'failed' || (valid && !valid(data))
            ? 'failed'
            : produced !== null && expected !== null && produced < expected
              ? 'partial'
              : 'done';
  return {
    id: r.id,
    projectId: r.project_id,
    kind: r.kind,
    stage: r.stage,
    scope: r.scope,
    title: r.title,
    status: r.status,
    log: r.log,
    result: r.result,
    requestedAt: r.requested_at,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    requestedBy: r.requested_by ?? '',
    autopilotRun: r.autopilot_run ?? null,
    input: Object.fromEntries(Object.entries(input).filter(([k]) => !k.startsWith('_'))),
    data,
    beatAt: r.beat_at ?? null,
    requeued: r.requeued ?? 0,
    produced,
    expected,
    blockedBy,
    outcome,
  };
}

/* ---------- בקשה ---------- */

function title(kind: AgentKind, stage: AgentStage, scope: 'pilot' | 'all', input: Record<string, unknown>, count: number) {
  if (kind === 'qa') return `בדיקת איכות · ${STAGE_HE[stage]}`;
  if (kind === 'realism') return `מעבר ריאליזם · ${count === 1 ? 'תמונה אחת' : `${count} תמונות`}`;
  if (kind === 'look') return 'דמויות ולוק · רפרנסים מאושרים לשוטים';
  if (kind === 'motion') return `מושן גרפיק בקוד · ${count === 1 ? 'שוט אחד' : `${count} שוטים`}${Array.isArray(input.redo) && input.redo.length ? ' · תיקון' : ''}`;
  if (kind === 'final_qa') return `בדיקה סופית של הסרטון · סבב ${Number(input.round) || 1}`;
  if (kind === 'edit_fix') return `תיקון עריכה לפי הבדיקה הסופית · סבב ${Number(input.round) || 1}`;
  if (kind === 'flight') return 'בדיקת מוכנות · דפדפן, היגספילד ודיסק';
  return `היגספילד אנלימיטד · ${STAGE_HE[stage]} · ${scope === 'pilot' ? 'פיילוט (שוט אחד)' : 'כל השוטים'}`;
}

type Group = 'all' | 'faces' | 'others';
const GROUP_HE: Record<Group, string> = { all: 'כל השוטים', faces: 'שוטי פנים', others: 'שוטים בלי פנים' };

function animationPlan(
  ctx: Ctx,
  projectId: string,
  scope: 'pilot' | 'all',
  sel: { group: Group; model?: string; faceModel?: string; otherModel?: string; resolution?: string; faceResolution?: string; otherResolution?: string },
): AnimPlanItem[] {
  for (const id of [sel.model, sel.faceModel, sel.otherModel]) if (id && !VIDEO_MODELS.some((m) => m.id === id)) throw new GateError('מודל הנפשה לא מוכר', 400);
  for (const r of [sel.resolution, sel.faceResolution, sel.otherResolution]) if (r && !isVideoRes(r)) throw new GateError('איכות הנפשה לא מוכרת', 400);
  const p = getProject(ctx.db, projectId)!;
  const sb = currentStoryboard(ctx.db, projectId);
  const shots = new Map((sb ? listShots(ctx.db, sb.id) : []).map((x) => [x.id, x]));
  const req = externalRequests(ctx, projectId);
  let items = (req.animation as Array<{ shotId: string; shotNumber: number; approvedFrame?: unknown }>)
    .filter((i) => i.approvedFrame)
    .map((i) => {
      const s = shots.get(i.shotId);
      const face = !!s && isFaceShot(s);
      const chosen = (face ? sel.faceModel : sel.otherModel) || sel.model;
      const m = chosen ? videoModel(chosen) : videoModelForShot(s?.animationModel ?? '', p.settings.videoModel);
      const res = hfVideoRes(m.id, (face ? sel.faceResolution : sel.otherResolution) || sel.resolution);
      return { shotId: i.shotId, shotNumber: i.shotNumber, face, model: m.id, resolution: res };
    })
    .filter((i) => sel.group === 'all' || i.face === (sel.group === 'faces'));
  if (!items.length)
    throw new GateError(
      sel.group === 'faces' ? 'אין שוטי פנים עם תמונה מאושרת שמחכים להנפשה' : sel.group === 'others' ? 'אין שוטים בלי פנים עם תמונה מאושרת שמחכים להנפשה' : 'אין שוטים עם תמונה מאושרת שמחכים להנפשה',
      409,
    );
  if (scope === 'pilot') items = items.slice(0, 1);
  return items;
}

const modelName = (id: string) => videoModel(id).label.split(' · ')[0];

/**
 * על מה השרת יספור: שוטים (יצירה) או טייקים (בדיקה), וכמה מצפים לקבל.
 * null = הסוג הזה לא נספר (לוק, בדיקה סופית, תיקון עריכה, מוכנות, תמונות סטורי בורד בטיוטה).
 */
function targetsOf(
  ctx: Ctx,
  projectId: string,
  kind: AgentKind,
  stage: AgentStage,
  scope: 'pilot' | 'all',
  t: { shotIds?: string[]; plan?: AnimPlanItem[]; variants?: number; preview?: boolean },
): { _targets: string[]; _expected: number; _variants: number } | null {
  const variants = Math.max(1, Math.min(4, Math.round(t.variants ?? 1)));
  if (kind === 'hf_unlimited' && !t.preview) {
    let ids = t.shotIds?.length ? t.shotIds : t.plan ? t.plan.map((i) => i.shotId) : null;
    if (!ids) {
      const req = externalRequests(ctx, projectId);
      ids = (stage === 'images' ? req.images : (req.animation as Array<{ approvedFrame?: unknown }>).filter((i) => i.approvedFrame)).map((i) => (i as { shotId: string }).shotId);
      if (scope === 'pilot') ids = ids.slice(0, 1);
    }
    return { _targets: ids, _expected: ids.length * variants, _variants: variants };
  }
  if (kind === 'motion') return t.shotIds ? { _targets: t.shotIds, _expected: t.shotIds.length, _variants: 1 } : null;
  if (kind === 'realism') {
    const ids = realismMedia(ctx, projectId, t.shotIds).map((m) => m.id);
    return { _targets: ids, _expected: ids.length, _variants: 1 };
  }
  if (kind === 'qa') {
    const { latest } = latestMedia(ctx, projectId);
    const sb = currentStoryboard(ctx.db, projectId);
    const shots = (sb ? listShots(ctx.db, sb.id) : []).filter((s) => !t.shotIds?.length || t.shotIds.includes(s.id));
    const ids = shots
      .map((s) => latest.get(`${stage === 'animation' ? 'clip' : stage === 'lipsync' ? 'lipsync' : 'frame'}:${s.id}`))
      .filter((m) => m && (m.status === 'ready' || (!!t.shotIds?.length && m.status === 'approved')))
      .map((m) => m!.id);
    return { _targets: ids, _expected: ids.length, _variants: 1 };
  }
  return null;
}

/** הקלט החופשי של המשימה: אובייקט JSON קטן בלבד */
function cleanInput(v: unknown): Record<string, unknown> {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw new GateError('קלט המשימה צריך להיות אובייקט', 400);
  const text = JSON.stringify(v);
  if (text.length > 20_000) throw new GateError('קלט המשימה גדול מדי', 413);
  return Object.fromEntries(Object.entries(JSON.parse(text) as Record<string, unknown>).filter(([k]) => !k.startsWith('_')));
}

/** התמונות שמעבר הריאליזם בודק: התמונה הנוכחית (מאושרת או מוכנה) של כל שוט שנבחר, או של כל השוטים */
function realismMedia(ctx: Ctx, projectId: string, shotIds: string[] | undefined) {
  const { latest } = latestMedia(ctx, projectId);
  const sb = currentStoryboard(ctx.db, projectId);
  return (sb ? listShots(ctx.db, sb.id) : [])
    .filter((s) => !shotIds?.length || shotIds.includes(s.id))
    .map((s) => latest.get(`frame:${s.id}`))
    .filter((m): m is NonNullable<typeof m> => !!m && (m.status === 'approved' || m.status === 'ready'));
}

/** בדיקות לפי סוג: יש על מה לעבוד */
function checkKind(ctx: Ctx, projectId: string, kind: AgentKind, input: Record<string, unknown>, shotIds: string[] | undefined) {
  if (kind === 'realism') {
    const media = realismMedia(ctx, projectId, shotIds);
    if (!media.length) throw new GateError('אין תמונות מאושרות או מוכנות לבדיקת ריאליזם', 409);
    return media.map((m) => m.shotId!).filter(Boolean);
  }
  if (kind === 'look' && !currentStoryboard(ctx.db, projectId)) throw new GateError('אין עדיין סטורי בורד שאפשר לצרף אליו רפרנסים', 409);
  if (kind === 'motion') {
    const motion = externalRequests(ctx, projectId).motion.map((s) => s.shotId);
    const ids = shotIds?.length ? shotIds.filter((id) => motion.includes(id)) : motion;
    if (!ids.length) throw new GateError('אין שוטי מושן גרפיק לבנות', 409);
    return ids;
  }
  if (kind === 'final_qa' || kind === 'edit_fix') {
    const m = typeof input.mediaId === 'string' ? getMedia(ctx.db, input.mediaId) : null;
    if (!m || m.projectId !== projectId || m.kind !== 'final') throw new GateError('חסר הסרטון הסופי לבדיקה (mediaId)', 400);
    if (kind === 'edit_fix' && (!Array.isArray(input.issues) || !input.issues.length)) throw new GateError('אין ממצאים לתקן', 400);
  }
  return shotIds;
}

/** משימה אמיתית הגיעה: הבדיקה האוטומטית שרצה מפנה את העובד, ומה שלא נבדק ייבדק אחר כך */
function yieldAutoQa(ctx: Ctx, projectId: string) {
  const rows = ctx.db
    .prepare("SELECT id FROM agent_tasks WHERE requested_by = ? AND (status = 'running' OR (status = 'queued' AND project_id = ?))")
    .all(AUTO_QA_BY, projectId) as Array<{ id: string }>;
  for (const r of rows) cancelTask(ctx, r.id);
}

export function requestAgentTask(
  ctx: Ctx,
  projectId: string,
  input: {
    kind?: string;
    stage?: string;
    scope?: string;
    note?: string;
    shotIds?: string[];
    variants?: number;
    group?: string;
    model?: string;
    faceModel?: string;
    otherModel?: string;
    resolution?: string;
    faceResolution?: string;
    otherResolution?: string;
    /** תמונות סטורי בורד בטיוטה (previewAssetId) לשוטים שתוקנו — לא טייקים של הפקה */
    preview?: boolean;
    /** מי ביקש (ברירת מחדל: הטייס כשהוא מבקש, אחרת אוהד) */
    by?: string;
    /** הקלט של המשימה: final_qa / edit_fix {mediaId, round, issues}, motion {redo} */
    input?: Record<string, unknown>;
  },
) {
  const p = getProject(ctx.db, projectId);
  if (!p) throw new NotFoundError('פרויקט');
  const kind = AGENT_KINDS.find((k) => k === input.kind);
  if (!kind) throw new GateError('סוג משימה לא מוכר', 400);
  const stage: AgentStage = KIND_STAGE[kind] ?? (input.stage === 'animation' ? 'animation' : input.stage === 'lipsync' && kind === 'qa' ? 'lipsync' : 'images');
  const scope = input.scope === 'pilot' ? 'pilot' : 'all';
  const actor = input.by || (ctx.auto ? AUTOPILOT_ACTOR : 'אוהד');
  const extra = cleanInput(input.input);
  const given = Array.isArray(input.shotIds) ? [...new Set(input.shotIds.filter((s): s is string => typeof s === 'string' && !!s))] : undefined;
  const shotIdsIn = given?.length ? given : undefined;
  for (const m of [input.model, input.faceModel, input.otherModel])
    if (typeof m === 'string' && m && !VIDEO_MODELS.some((x) => x.id === m)) throw new GateError('מודל הנפשה לא מוכר', 400);
  const shotIds = checkKind(ctx, projectId, kind, extra, shotIdsIn);
  const note = String(input.note ?? '').slice(0, 500);
  if (actor !== AUTO_QA_BY) yieldAutoQa(ctx, projectId);
  const active = ctx.db
    .prepare("SELECT * FROM agent_tasks WHERE project_id = ? AND kind = ? AND stage = ? AND status IN ('queued','running') ORDER BY requested_at, rowid")
    .all(projectId, kind, stage) as Row[];
  if (active.length) {
    // תיקון לשוטים נבחרים בזמן שמשימה כבר בתור / רצה: לא נזרק לפח —
    // מצטרף למשימה שעוד ממתינה (אותו סוג), או נכנס לתור אחרי המשימה שרצה עכשיו
    const ids = kind === 'hf_unlimited' || kind === 'qa' ? (shotIdsIn ?? []) : [];
    if (!ids.length || (input.variants && input.variants > 1)) throw new GateError('המשימה הזו כבר רצה', 409);
    // משימה ממתינה מאותו סוג (שוטים נבחרים, טייק / תמונת סטורי בורד) — מצטרפים אליה.
    // אין כזו (רק משימה כללית, או מסוג אחר) — משימה חדשה בתור אחריה, לא שגיאה שמעלימה את התיקון
    const queued = active.find((t) => t.status === 'queued' && !!t.shot_ids && !!t.preview === !!input.preview);
    if (queued) {
      const prev = JSON.parse(queued.shot_ids!) as string[];
      const merged = [...new Set([...prev, ...ids])];
      const qNote = queued.note || note;
      const prompt = buildAgentPrompt(ctx, projectId, kind, stage, queued.scope, qNote, { shotIds: merged, variants: 1, preview: !!queued.preview });
      const qInput = { ...obj(parse<unknown>(queued.input ?? null, {})), ...(targetsOf(ctx, projectId, kind, stage, queued.scope, { shotIds: merged, preview: !!queued.preview }) ?? {}) };
      if (merged.length === prev.length) {
        // אותו שוט תוקן שוב לפני שהמשימה התחילה — ההוראות נבנות מחדש מהשוט המעודכן
        ctx.db.prepare('UPDATE agent_tasks SET prompt = ?, input = ? WHERE id = ?').run(prompt, json(qInput), queued.id);
        return getTask(ctx, queued.id);
      }
      const t =
        kind === 'qa'
          ? `בדיקת איכות · ${STAGE_HE[stage]} · ${merged.length} שוטים`
          : queued.preview
            ? `היגספילד אנלימיטד · תמונות סטורי בורד · תיקון (${merged.length} שוטים)`
            : `היגספילד אנלימיטד · ${STAGE_HE[stage]} · תיקון (${merged.length} שוטים)`;
      ctx.db.prepare('UPDATE agent_tasks SET shot_ids = ?, title = ?, prompt = ?, input = ? WHERE id = ?').run(JSON.stringify(merged), t, prompt, json(qInput), queued.id);
      emit(ctx, { projectId, type: 'project.progress', actor, message: `▶ נוסף למשימה שבתור: ${t}`, payload: { agentTask: queued.id } });
      return getTask(ctx, queued.id);
    }
    // משימה רצה עכשיו — המשימה החדשה נכנסת לתור אחריה (העובד מריץ אחת בכל פעם)
  }
  // הנפשה מותאמת באנלימיטד: קבוצת שוטים (פנים / שאר) ו/או מודל לבחירה
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  const group: Group = input.group === 'faces' || input.group === 'others' ? input.group : 'all';
  const sel = {
    group,
    model: str(input.model),
    faceModel: str(input.faceModel),
    otherModel: str(input.otherModel),
    resolution: str(input.resolution),
    faceResolution: str(input.faceResolution),
    otherResolution: str(input.otherResolution),
  };
  const custom =
    kind === 'hf_unlimited' &&
    stage === 'animation' &&
    !shotIdsIn &&
    (group !== 'all' || !!sel.model || !!sel.faceModel || !!sel.otherModel || !!sel.resolution || !!sel.faceResolution || !!sel.otherResolution);
  const plan = custom ? animationPlan(ctx, projectId, scope, sel) : undefined;
  if (kind === 'hf_unlimited' && !shotIdsIn && !plan) {
    const req = externalRequests(ctx, projectId);
    const pending = stage === 'images' ? req.images : (req.animation as Array<{ approvedFrame?: unknown }>).filter((i) => i.approvedFrame);
    if (!pending.length) throw new GateError(stage === 'images' ? 'אין שוטים שמחכים לתמונה' : 'אין שוטים עם תמונה מאושרת שמחכים להנפשה', 409);
  }
  const id = uid();
  const at = ts(ctx);
  const planModels = plan ? [...new Set(plan.map((i) => `${modelName(i.model)} ${videoResLabel(i.resolution)}`))].join(' + ') : '';
  const newOnly = kind === 'hf_unlimited' && stage === 'images' && !!shotIdsIn && (input.variants ?? 1) <= 1 && newShotIds(ctx, projectId, shotIdsIn).length === shotIdsIn.length;
  const t = newOnly
    ? `היגספילד אנלימיטד · ${shotIdsIn!.length === 1 ? 'שוט חדש' : `${shotIdsIn!.length} שוטים חדשים`}`
    : plan
    ? `היגספילד אנלימיטד · הנפשה · ${GROUP_HE[group]} · ${planModels} · ${scope === 'pilot' ? 'פיילוט (שוט אחד)' : `${plan.length} שוטים`}`
    : kind === 'hf_unlimited' && input.preview && shotIdsIn
      ? `היגספילד אנלימיטד · תמונות סטורי בורד · תיקון (${shotIdsIn.length} שוטים)`
      : kind === 'hf_unlimited' && shotIdsIn
        ? `היגספילד אנלימיטד · ${STAGE_HE[stage]} · ${(input.variants ?? 1) > 1 ? `${input.variants} וריאציות` : 'תיקון'} (${shotIdsIn.length} שוטים)`
        : title(kind, stage, scope, extra, shotIds?.length ?? 0);
  const target = { shotIds, variants: input.variants, plan, preview: !!input.preview, input: extra };
  const stored = { ...extra, ...(targetsOf(ctx, projectId, kind, stage, scope, target) ?? {}) };
  ctx.db
    .prepare(
      "INSERT INTO agent_tasks (id, project_id, kind, stage, scope, title, prompt, status, log, result, requested_at, shot_ids, preview, note, requested_by, input, autopilot_run) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', '', '', ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      id,
      projectId,
      kind,
      stage,
      scope,
      t,
      buildAgentPrompt(ctx, projectId, kind, stage, scope, note, target),
      at,
      shotIds?.length ? JSON.stringify(shotIds) : null,
      input.preview ? 1 : 0,
      note,
      actor.slice(0, 60),
      json(stored),
      ctx.auto ? (ctx.autoRun ?? null) : null,
    );
  emit(ctx, { projectId, type: 'project.progress', actor, message: `▶ נשלח ל-Claude: ${t}`, payload: { agentTask: id } });
  return getTask(ctx, id);
}

/** שוטים שתמונה חדשה שלהם כבר בדרך: משימת תמונות של Claude לשוטים האלה בתור או רצה */
export function pendingImageShots(ctx: Ctx, projectId: string): Map<string, 'queued' | 'running'> {
  const rows = ctx.db
    .prepare("SELECT status, shot_ids FROM agent_tasks WHERE project_id = ? AND kind = 'hf_unlimited' AND stage = 'images' AND status IN ('queued','running') AND shot_ids IS NOT NULL")
    .all(projectId) as Array<{ status: 'queued' | 'running'; shot_ids: string }>;
  const out = new Map<string, 'queued' | 'running'>();
  for (const r of rows) {
    let ids: string[] = [];
    try {
      ids = JSON.parse(r.shot_ids);
    } catch {
      continue;
    }
    for (const id of ids) if (out.get(id) !== 'running') out.set(id, r.status);
  }
  // מסלול קרדיטים: הרצה של ה-CLI לשוטים נבחרים
  const runs = ctx.db
    .prepare("SELECT status, shot_ids FROM hf_runs WHERE project_id = ? AND stage = 'images' AND status IN ('queued','running') AND shot_ids IS NOT NULL")
    .all(projectId) as Array<{ status: 'queued' | 'running'; shot_ids: string }>;
  for (const r of runs) {
    let ids: string[] = [];
    try {
      ids = JSON.parse(r.shot_ids);
    } catch {
      continue;
    }
    for (const id of ids) if (out.get(id) !== 'running') out.set(id, r.status);
  }
  // שוט שתוקן ומחכה שההרצה הנוכחית תסתיים — יישלח לבד (shot_image_retry)
  for (const r of ctx.db.prepare('SELECT shot_id FROM shot_image_retry WHERE project_id = ?').all(projectId) as Array<{ shot_id: string }>)
    if (!out.has(r.shot_id)) out.set(r.shot_id, 'queued');
  return out;
}

export function getTask(ctx: Ctx, id: string) {
  const r = rowOf(ctx, id);
  if (!r) throw new NotFoundError('משימה');
  return map(ctx, r);
}

export function listTasks(ctx: Ctx, projectId: string) {
  return (ctx.db.prepare('SELECT * FROM agent_tasks WHERE project_id = ? ORDER BY requested_at DESC, rowid DESC LIMIT 20').all(projectId) as Row[]).map((r) => map(ctx, r));
}

/* ---------- העובד ---------- */

/** מי לקח את המשימה (שם העובד; ריק = גרסה ישנה שלא מזדהה) */
const workerKey = (id: string) => `agent_worker:${id}`;
const claimant = (ctx: Ctx, id: string) => (ctx.db.prepare('SELECT value FROM meta WHERE key = ?').get(workerKey(id)) as { value: string } | undefined)?.value ?? null;
const cleanWorker = (v: unknown) => String(v ?? '').trim().slice(0, 60);

/**
 * העובד במחשב: המשימה הבאה, עם ההוראות. רק פרויקטים פעילים, ומשימה של הטייס רק כשההרצה שלו רצה או מחכה.
 * בדיקת מוכנות רצה לכל פרויקט. משימה שחזרה לתור מקבלת בראש ההוראות "לא לעשות שוב מה שכבר נעשה".
 */
export function nextTask(ctx: Ctx, worker = '') {
  const who = cleanWorker(worker);
  beat(ctx, 'agent', who);
  for (;;) {
    const r = ctx.db
      .prepare(
        `SELECT t.* FROM agent_tasks t JOIN projects p ON p.id = t.project_id LEFT JOIN autopilot_runs a ON a.id = t.autopilot_run
         WHERE t.status = 'queued' AND (t.kind = 'flight' OR (p.pipeline_state = 'active' AND (t.autopilot_run IS NULL OR a.status IN ('running','waiting'))))
         ORDER BY (t.requested_by = '${AUTO_QA_BY}'), t.requested_at, t.rowid LIMIT 1`,
      )
      .get() as Row | undefined;
    if (!r) return null;
    const at = ts(ctx);
    const took = tx(ctx.db, () => {
      const u = ctx.db.prepare("UPDATE agent_tasks SET status = 'running', started_at = COALESCE(started_at, ?), beat_at = ? WHERE id = ? AND status = 'queued'").run(at, at, r.id);
      if (u.changes) ctx.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(workerKey(r.id), who);
      return !!u.changes;
    });
    if (!took) continue;
    const now = rowOf(ctx, r.id)!;
    return { ...map(ctx, now), prompt: (now.requeued ? `${restartNote(now.started_at)}\n` : '') + now.prompt };
  }
}

/** האם העובד שמדווח הוא זה שלקח את המשימה (עובד בלי שם תמיד נחשב שלה) */
function isClaimant(ctx: Ctx, id: string, who: string) {
  const c = claimant(ctx, id);
  return !who || !c || c === who;
}

const LOST = 'העובד במחשב הפסיק לדווח';

/**
 * דיווח של העובד: סימן חיים בכל פנייה, יומן, ובסוף תוצאה. התשובה כוללת status — כך העובד רואה ביטול.
 * סיום שנשלח שוב לא נרשם פעמיים. שורת RESULT_JSON בסוף התשובה נקראת ל-data ויורדת מהטקסט לאוהד.
 */
/** כמה מטקסט התוצאה נשמר (כמו resultChars של agent-worker.cjs) */
export const RESULT_CHARS = 8000;

export function reportTask(ctx: Ctx, id: string, body: { status?: string; log?: string; result?: string; worker?: string }) {
  const who = cleanWorker(body.worker);
  beat(ctx, 'agent', who);
  return tx(ctx.db, () => {
    const r = rowOf(ctx, id);
    if (!r) throw new NotFoundError('משימה');
    if (r.status === 'cancelled') return map(ctx, r);
    const incoming = body.status === 'done' || body.status === 'failed' || body.status === 'running' ? body.status : null;
    const final = incoming === 'done' || incoming === 'failed';
    const wasFinal = r.status === 'done' || r.status === 'failed';
    // עובדה מאוחרת: המשימה נכשלה כי העובד שתק, ועכשיו הוא מדווח שסיים — נרשם. כל סיום אחר שחוזר — כבר נרשם
    const late = r.status === 'failed' && r.result.startsWith(LOST) && incoming === 'done';
    if (wasFinal && !late) return map(ctx, r);
    // משימה שעברה לעובד אחר: הדיווחים של הקודם לא נוגעים בה
    if (r.status === 'running' && !isClaimant(ctx, id, who)) return map(ctx, r);
    const at = ts(ctx);
    // חזרה לתור כי העובד שתק, ואף אחד לא לקח אותה בינתיים — ממשיכה אצלו
    const revive = r.status === 'queued' && !!r.started_at && (r.requeued ?? 0) > 0 && isClaimant(ctx, id, who);
    if (r.status === 'queued' && !revive) return map(ctx, r);
    let log = body.log === undefined ? r.log : String(body.log);
    let result = r.result;
    let data = r.data ?? null;
    if (body.result !== undefined) {
      const parsed = parseAgentResult(String(body.result).slice(-20_000));
      result = parsed.text;
      if (parsed.data) data = json(parsed.data);
      if (parsed.error) log = `${log}\n${parsed.error}`.trim();
    }
    const status = final ? incoming! : 'running';
    ctx.db
      .prepare('UPDATE agent_tasks SET status = ?, log = ?, result = ?, data = ?, beat_at = ?, finished_at = ? WHERE id = ?')
      // העובד שולח את 8000 התווים האחרונים (RESULT_JSON בסוף, נקרא למעלה); נשמרים כולם
      .run(status, log.slice(-4000), result.slice(0, RESULT_CHARS), data, at, final ? at : null, id);
    const now = rowOf(ctx, id)!;
    if (!final) return map(ctx, now);
    const t = map(ctx, now);
    if (t.kind === 'final_qa') saveFinalReport(ctx, t);
    const mark = t.outcome === 'done' ? '✓' : t.outcome === 'partial' ? '◐' : t.outcome === 'blocked' ? '⛔' : '✗';
    const counts = t.outcome === 'partial' && t.produced !== null ? ` (${t.produced} מתוך ${t.expected})` : '';
    emit(ctx, {
      projectId: t.projectId,
      type: 'project.progress',
      actor: 'Claude',
      message: `${mark} ${t.title}${counts}: ${(result || t.blockedBy.map((b) => b.detail).join(' · ')).slice(0, 300)}`,
      payload: { agentTask: id, status, outcome: t.outcome },
    });
    alertOwner(ctx, t, !!now.shot_ids);
    return t;
  });
}

/** שולח ההתראות "מחכה לך" על הרצות ברקע שנעצרו */
export const BG_BY = 'Claude ברקע';

const BLOCK_FIX: Record<string, string> = {
  not_logged_in: 'להתחבר ב-Chrome הנפרד (היגספילד: חשבון ohadhiggs דרך גוגל של GNSS)',
  chrome_offline: 'לפתוח את ה-Chrome הנפרד או להעיר את המחשב',
  upgrade_required: 'לבדוק את המנוי בהיגספילד',
  no_unlimited: 'לבדוק שיש אנלימיטד לדגם הזה בהיגספילד',
  credits_button: 'להחליט אם להריץ בקרדיטים',
  captcha: 'לפתור את ה-captcha ב-Chrome הנפרד',
  disk: 'לפנות מקום בכונן',
};

/**
 * הרצה ברקע שנעצרה על משהו שרק אוהד יכול לפתור (היגספילד התנתק, Chrome סגור, captcha) — או תיקון שוט שנכשל —
 * קופצת מיד כ"מחכה לך" (פעמון + Push), במקום להיקבר בהיסטוריה עד שמישהו שם לב שהתיקונים "לא זזים" (KAMI, 14.12).
 * הודעה חדשה על אותו פרויקט מחליפה את הקודמת, והרצה שהצליחה אחריה סוגרת אותה.
 */
function alertOwner(ctx: Ctx, t: AgentTask, shotRun: boolean) {
  if (t.requestedBy === AUTO_QA_BY) return;
  try {
    if (t.outcome === 'done' || t.outcome === 'partial') {
      resolveAttention(ctx, { projectId: t.projectId, titlePrefix: `⏳ ${BG_BY} מחכה לך` });
      return;
    }
    const blocked = t.outcome === 'blocked';
    if (!blocked && !(t.outcome === 'failed' && t.kind === 'hf_unlimited')) return;
    const why = blocked
      ? t.blockedBy.map((b) => b.detail).find(Boolean) || 'ההרצה נעצרה'
      : String(t.result || 'ההרצה נכשלה').trim().split(/\n/)[0] || 'ההרצה נכשלה';
    const fix = blocked ? t.blockedBy.map((b) => BLOCK_FIX[b.code]).find(Boolean) : '';
    const again = shotRun ? 'ואז "↻ הרץ שוב" בכרטיס השוט' : 'ואז לשלוח את המשימה שוב';
    needsOwner(ctx, {
      projectId: t.projectId,
      by: BG_BY,
      text: `⛔ "${t.title}" לא רץ: ${why.slice(0, 200)}. מה צריך ממך: ${fix || 'לבדוק מה עצר'} ${again}.`,
      link: `/projects/${t.projectId}`,
    });
  } catch {
    // ההתראה לא מפילה את דיווח העובד
  }
}

/**
 * הבדיקה הסופית נשמרת כדוח איכות של הסרטון. עובר רק כשClaude אמר "עבר", אין ממצא חוסם,
 * וכל כללי הברזל של עריכה / סאונד / מסירה / תסריט נבדקו. כל השאר: לא עבר או לא ודאי.
 */
function saveFinalReport(ctx: Ctx, t: AgentTask) {
  const d = t.data;
  if (typeof d.passed !== 'boolean') return;
  const mediaId = String(t.input.mediaId ?? '');
  const sb = currentStoryboard(ctx.db, t.projectId);
  const byNumber = new Map((sb ? listShots(ctx.db, sb.id) : []).map((s) => [s.number, s.id]));
  const issues = (Array.isArray(d.issues) ? d.issues : [])
    .map((i) => cleanIssue({ source: 'vision', ...obj(i) }))
    .filter((i): i is NonNullable<typeof i> => !!i)
    .map((i) => (i.shotId || !i.shotNumber ? i : { ...i, shotId: byNumber.get(i.shotNumber) ?? null }));
  const rules = (Array.isArray(d.rulesChecked) ? d.rulesChecked : []).map((x) => String(x).slice(0, 80));
  let iron: string[] = [];
  try {
    iron = dnaChecks(ctx, t.projectId, ['script', 'voice', 'audio', 'edit', 'delivery'])
      .filter((c) => c.strength === 'iron')
      .map((c) => c.id);
  } catch {
    iron = [];
  }
  const unchecked = iron.filter((x) => !rules.includes(x));
  const verdict = d.passed === false || issues.some((i) => i.severity === 'fail') ? 'fail' : unchecked.length ? 'unsure' : 'pass';
  const score = typeof d.score === 'number' && Number.isFinite(d.score) ? Math.max(0, Math.min(100, d.score)) : null;
  const media = getMedia(ctx.db, mediaId);
  const round = Number(t.input.round);
  const summary = [String(d.summary ?? '').trim(), unchecked.length ? `כללי ברזל שלא נבדקו: ${unchecked.join(', ')}` : ''].filter(Boolean).join('\n');
  saveQualityReport(ctx, {
    projectId: t.projectId,
    subject: 'final',
    subjectId: mediaId,
    passed: verdict === 'pass',
    verdict,
    artifact: artifactOf(mediaId, media?.assetId ?? ''),
    rulesChecked: rules,
    score,
    issues,
    summary,
    by: 'Claude',
    ...(Number.isInteger(round) && round > 0 ? { round } : {}),
  });
}

export function cancelTask(ctx: Ctx, id: string) {
  const t = getTask(ctx, id);
  if (t.status === 'queued' || t.status === 'running') ctx.db.prepare("UPDATE agent_tasks SET status = 'cancelled', finished_at = ? WHERE id = ?").run(ts(ctx), id);
  return getTask(ctx, id);
}

/**
 * "↻ הרץ שוב" על הרצת אנלימיטד לשוטים שנעצרה (למשל היגספילד לא היה מחובר) או נכשלה:
 * משימה חדשה לאותם שוטים, אותו שלב ואותו סוג (טייק / תמונת סטורי בורד). ההוראות נבנות מחדש מהשוט העדכני.
 */
export function retryTask(ctx: Ctx, id: string) {
  const r = rowOf(ctx, id);
  if (!r) throw new NotFoundError('משימה');
  if (r.kind !== 'hf_unlimited' || !r.shot_ids) throw new GateError('אפשר להריץ שוב רק תיקון של שוטים בהיגספילד', 400);
  if (r.status === 'queued' || r.status === 'running') return getTask(ctx, id);
  const shotIds = parse<unknown>(r.shot_ids, []);
  return requestAgentTask(ctx, r.project_id, {
    kind: r.kind,
    stage: r.stage,
    scope: r.scope,
    note: r.note ?? '',
    shotIds: Array.isArray(shotIds) ? shotIds.map(String) : [],
    preview: !!r.preview,
  });
}

const LEASE_MIN = 20;

/** משימה שהעובד הפסיק לדווח עליה (נסגר / המחשב כבה): חוזרת לתור פעם אחת, ואז נכשלת בהודעה ברורה */
export function requeueStuckAgentTasks(ctx: Ctx): number {
  const before = new Date(ctx.now().getTime() - LEASE_MIN * 60_000).toISOString();
  const rows = ctx.db.prepare("SELECT * FROM agent_tasks WHERE status = 'running' AND COALESCE(beat_at, started_at) < ?").all(before) as Row[];
  let n = 0;
  for (const r of rows)
    tx(ctx.db, () => {
      if ((r.requeued ?? 0) < 1) {
        n += Number(ctx.db.prepare("UPDATE agent_tasks SET status = 'queued', requeued = requeued + 1 WHERE id = ? AND status = 'running'").run(r.id).changes);
        return;
      }
      const msg = `${LOST} ${LEASE_MIN} דקות, פעמיים. מה שכבר הועלה נשמר; אפשר לשלוח את המשימה שוב`;
      const u = ctx.db.prepare("UPDATE agent_tasks SET status = 'failed', result = ?, finished_at = ? WHERE id = ? AND status = 'running'").run(msg, ts(ctx), r.id);
      if (!u.changes) return;
      n++;
      emit(ctx, { projectId: r.project_id, type: 'project.progress', actor: 'Claude', message: `✗ ${r.title}: ${msg}`, payload: { agentTask: r.id, status: 'failed', outcome: 'failed' } });
      if (r.requested_by === AUTO_QA_BY) return;
      try {
        needsOwner(ctx, {
          projectId: r.project_id,
          by: BG_BY,
          text: `⛔ "${r.title}" לא רץ: העובד ברקע במחשב הפסיק לענות (המחשב כבוי, ישן או שהעובד נסגר). מה צריך ממך: להעיר את המחשב ${r.shot_ids ? 'ואז "↻ הרץ שוב" בכרטיס השוט' : 'ואז לשלוח את המשימה שוב'}.`,
          link: `/projects/${r.project_id}`,
        });
      } catch {
        // ההתראה לא מפילה את הניקוי
      }
    });
  return n;
}
