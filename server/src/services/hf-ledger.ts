/**
 * יומן ההוצאות של היגספילד: שורה לכל שוט × טייק (hf_run_items), שנכתבת לפני שקרדיט יוצא ונסגרת רק מול ראיה.
 * כל השאר נגזר משני כללים: קרדיט שאולי יצא נספר כאילו יצא, ושוט שאולי כבר נוצר לא נוצר שוב לפני שבודקים.
 *
 *   queued     עוד לא נוצר. attempts = כמה פעמים נמסר לעובד; 0 = ודאי שלא נוצר
 *   submitted  נוצר אצל היגספילד ויש מזהה ג'וב — עוקבים אחריו, לעולם לא יוצרים שוב
 *   unknown    אולי נוצר ואין מזהה — קודם מחפשים בהיגספילד. נספר לפי ההערכה
 *   done       התוצר נמצא במערכת
 *   failed     ודאי שלא נוצר, או נכשל אצל הספק
 */
import {
  CAPPED_FAMILIES,
  MODEL_FAMILY_LABELS,
  autopilotPolicySchema,
  defaultPolicy,
  hfCostLabel,
  isCappedFamily,
  isOwnerOnlyModel,
  modelFamily,
  type AutopilotPolicy,
  type CappedFamily,
  type ModelFamily,
} from '@apos/shared';
import type { Ctx } from '../context.js';
import { GateError, NotFoundError } from '../context.js';
import { parse, tx } from '../db/db.js';
import { emit } from '../workflow/events.js';

/** lipsync = קליפ ליפסינק (Intone); המשפחה לפי המודל (intone = other, נספר בתקרה הכוללת) */
export type HfItemKind = 'frame' | 'clip' | 'lipsync';
export type HfItemStatus = 'queued' | 'submitted' | 'done' | 'failed' | 'unknown';

export interface HfRunItem {
  id: string;
  runId: string;
  projectId: string;
  shotId: string;
  kind: HfItemKind;
  variant: number;
  status: HfItemStatus;
  providerJobId: string | null;
  resultUrl: string | null;
  mediaId: string | null;
  estCredits: number;
  credits: number | null;
  attempts: number;
  error: string;
  submittedAt: string | null;
  updatedAt: string;
}

export interface HfItemRow {
  id: string;
  run_id: string;
  project_id: string;
  shot_id: string;
  kind: HfItemKind;
  variant: number;
  status: HfItemStatus;
  provider_job_id: string | null;
  result_url: string | null;
  media_id: string | null;
  est_credits: number;
  credits: number | null;
  attempts: number;
  error: string;
  submitted_at: string | null;
  updated_at: string;
  /** המודל שנמסר לעובד (שורות ישנות: null, ואז לפי ההרצה) */
  model?: string | null;
}

interface RunRow {
  id: string;
  project_id: string;
  stage: string;
  status: string;
  started_at: string | null;
  autopilot_run: string | null;
  requeued: number;
}

export const itemView = (r: HfItemRow): HfRunItem => ({
  id: r.id,
  runId: r.run_id,
  projectId: r.project_id,
  shotId: r.shot_id,
  kind: r.kind,
  variant: r.variant,
  status: r.status,
  providerJobId: r.provider_job_id,
  resultUrl: r.result_url,
  mediaId: r.media_id,
  estCredits: r.est_credits,
  credits: r.credits,
  attempts: r.attempts,
  error: r.error,
  submittedAt: r.submitted_at,
  updatedAt: r.updated_at,
});

const RUN_ACTIVE = new Set(['queued', 'running']);
export const round2 = (n: number) => Math.round(n * 100) / 100;
const ts = (ctx: Ctx) => ctx.now().toISOString();
const sum = (list: number[]) => list.reduce((a, b) => a + b, 0);

export const runItems = (ctx: Ctx, runId: string) => ctx.db.prepare('SELECT * FROM hf_run_items WHERE run_id = ? ORDER BY rowid').all(runId) as unknown as HfItemRow[];
const itemRow = (ctx: Ctx, id: string) => ctx.db.prepare('SELECT * FROM hf_run_items WHERE id = ?').get(id) as unknown as HfItemRow | undefined;
const runRow = (ctx: Ctx, id: string) =>
  ctx.db.prepare('SELECT id, project_id, stage, status, started_at, autopilot_run, requeued FROM hf_runs WHERE id = ?').get(id) as unknown as RunRow | undefined;
const setStatus = (ctx: Ctx, id: string, status: HfItemStatus, error: string) => ctx.db.prepare('UPDATE hf_run_items SET status = ?, error = ? WHERE id = ?').run(status, error, id);

const metaGet = (ctx: Ctx, key: string) => (ctx.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;
const metaSet = (ctx: Ctx, key: string, value: string) =>
  ctx.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);

/**
 * טביעת האצבע של מה שנמסר לעובד (מודל, פרמטרים, פרומפט, רפרנסים): פריט שאולי נוצר עובר להרצה חדשה
 * רק אם מבקשים בדיוק את אותו דבר. נשמרת עד שהפריט נסגר.
 */
export const setItemSig = (ctx: Ctx, itemId: string, sig: string) => metaSet(ctx, `hf_sig:${itemId}`, sig);
export const itemSig = (ctx: Ctx, itemId: string) => metaGet(ctx, `hf_sig:${itemId}`);
const dropSig = (ctx: Ctx, itemId: string) => ctx.db.prepare('DELETE FROM meta WHERE key = ?').run(`hf_sig:${itemId}`);

/** מי לקח את ההרצה. עובד שלא מזדהה הוא הגרסה הישנה: לא מדווח על פריטים, ולכן אין לו מזהי ג'ובים */
export const OLD_WORKER = 'old-worker';
export const setRunWorker = (ctx: Ctx, runId: string, worker: string) => metaSet(ctx, `hf_worker:${runId}`, worker || OLD_WORKER);
export const isIdentifiedRun = (ctx: Ctx, runId: string) => ![null, OLD_WORKER].includes(metaGet(ctx, `hf_worker:${runId}`));

/* ---------------- כמה יצא ---------------- */

const DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit' });
/** התאריך בישראל (YYYY-MM-DD) */
export const israelDay = (d: Date) => DAY.format(d);

type LedgerRow = HfItemRow & {
  run_status: string;
  autopilot_run: string | null;
  run_model?: string | null;
  run_face_model?: string | null;
  run_other_model?: string | null;
};

/**
 * משפחת המודל של שורה ביומן: המודל שנרשם לפריט; שורה ישנה בלי מודל — תמונה היא תמיד מודל תמונה,
 * וקליפ לפי המודלים של ההרצה, רק כשכולם מאותה משפחה. אחרת other (נספר רק בתקרה הכוללת).
 */
export function rowFamily(r: Pick<LedgerRow, 'kind' | 'model' | 'run_model' | 'run_face_model' | 'run_other_model'>): ModelFamily {
  if (r.model) return modelFamily(r.model, r.kind);
  if (r.kind === 'frame') return 'image';
  const fams = [...new Set([r.run_model, r.run_face_model, r.run_other_model].filter((m): m is string => !!m).map((m) => modelFamily(m, r.kind)))];
  return fams.length === 1 ? fams[0] : 'other';
}

/**
 * המשפחות שהשורה נספרת בתקרה שלהן. קליפ ישן שהמשפחה שלו לא ידועה (בלי מודל, וההרצה לא קבעה משפחה אחת)
 * נספר גם בתקרת Seedance וגם בתקרת Kling: משפחה לא מזוהה מקטינה את המרווח, לא מגדילה אותו.
 */
export function rowFamilies(r: Pick<LedgerRow, 'kind' | 'model' | 'run_model' | 'run_face_model' | 'run_other_model'>): ModelFamily[] {
  const f = rowFamily(r);
  if (f !== 'other' || r.model || r.kind !== 'clip') return [f];
  return ['seedance', 'kling'];
}

/** כמה הפריט תופס מהתקציב עכשיו */
function amountOf(r: Pick<LedgerRow, 'status' | 'credits' | 'est_credits' | 'attempts' | 'run_status'>): number {
  if (r.status === 'failed') return r.credits ?? 0;
  // נמסר לעובד ולא דווח עליו, וההרצה נסגרה: אולי נוצר
  if (r.status === 'queued') return RUN_ACTIVE.has(r.run_status) || r.attempts > 0 ? r.est_credits : 0;
  return r.credits ?? r.est_credits;
}

const dayOf = (ctx: Ctx, r: LedgerRow) =>
  israelDay(r.status === 'queued' && RUN_ACTIVE.has(r.run_status) ? ctx.now() : new Date(r.submitted_at ?? r.updated_at));

function ledger(ctx: Ctx, f: { projectId?: string; runId?: string }): LedgerRow[] {
  const where = [...(f.projectId ? ['i.project_id = ?'] : []), ...(f.runId ? ['(i.run_id = ? OR r.autopilot_run = ?)'] : [])];
  return ctx.db
    .prepare(
      `SELECT i.*, r.status AS run_status, r.autopilot_run AS autopilot_run, r.model AS run_model, r.face_model AS run_face_model, r.other_model AS run_other_model
       FROM hf_run_items i JOIN hf_runs r ON r.id = i.run_id${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`,
    )
    .all(...(f.projectId ? [f.projectId] : []), ...(f.runId ? [f.runId, f.runId] : [])) as unknown as LedgerRow[];
}

/**
 * קרדיטים שיצאו או שמורים: מה שנשלח (לפי העלות שדווחה, אחרת ההערכה), מה שלא ידוע אם נשלח, ומה שמחכה בהרצה פעילה.
 * runId = הרצת היגספילד אחת, או הרצת טייס שלמה. day = תאריך בישראל (true = היום).
 */
export function spentCredits(ctx: Ctx, f: { projectId?: string; runId?: string; day?: string | true } = {}): number {
  const day = f.day === true ? israelDay(ctx.now()) : f.day;
  return round2(
    sum(
      ledger(ctx, f)
        .filter((r) => !day || dayOf(ctx, r) === day)
        .map(amountOf),
    ),
  );
}

/** קרדיטים שיצאו או שמורים בפרויקט לכל משפחת מודלים (אותו חשבון כמו התקרה הכוללת) */
export function spentByFamily(ctx: Ctx, projectId: string): Record<ModelFamily, number> {
  const out: Record<ModelFamily, number> = { seedance: 0, kling: 0, image: 0, other: 0 };
  for (const r of ledger(ctx, { projectId })) for (const f of rowFamilies(r)) out[f] += amountOf(r);
  for (const k of Object.keys(out) as ModelFamily[]) out[k] = round2(out[k]);
  return out;
}

/* ---------------- מה מותר להוציא ---------------- */

export type SpendBlock = 'cap' | 'daily' | 'job' | 'owner_model' | 'route' | 'family';

/**
 * המדיניות שלפיה נשפטת הוצאה היא של הרצת הטייס עצמה. אין הרצה, היא לא פעילה, או שהמדיניות פגומה —
 * ברירת המחדל השמרנית (אנלימיטד, תקרה 0), כלומר לא מוציאים.
 */
export function livePolicy(ctx: Ctx, projectId: string, runId?: string | null): { policy: AutopilotPolicy; live: boolean; runId: string | null } {
  const row = (
    runId
      ? ctx.db.prepare('SELECT id, status, policy FROM autopilot_runs WHERE id = ? AND project_id = ?').get(runId, projectId)
      : ctx.db.prepare("SELECT id, status, policy FROM autopilot_runs WHERE project_id = ? AND status IN ('running','waiting') ORDER BY started_at DESC LIMIT 1").get(projectId)
  ) as { id: string; status: string; policy: string } | undefined;
  const live = row?.status === 'running' || row?.status === 'waiting';
  const parsed = live ? autopilotPolicySchema.safeParse(parse(row!.policy, null)) : null;
  return { policy: parsed?.success ? parsed.data : defaultPolicy(), live, runId: row?.id ?? null };
}

export interface SpendItem {
  est: number;
  model?: string;
  /** frame = תמונה (תמיד משפחת התמונה), clip = קליפ */
  kind?: 'frame' | 'clip';
  /** כמה מזה כבר נספר ביומן (פריט שאולי כבר נוצר ועובר להרצה החדשה) */
  reserved?: number;
}

/** השער לפני כל הוצאה של הטייס. לחיצה של אוהד (בלי ctx.auto) היא עצמה האישור */
export function guardSpend(ctx: Ctx, projectId: string, input: { items: SpendItem[]; what: string; faces?: boolean; lipsync?: boolean }) {
  if (!ctx.auto) return;
  const { policy, live } = livePolicy(ctx, projectId, ctx.autoRun);
  const spent = spentCredits(ctx, { projectId });
  const known = input.items.every((i) => Number.isFinite(i.est) && i.est >= 0);
  const est = known ? round2(sum(input.items.map((i) => i.est))) : 0;
  const extra = known ? round2(sum(input.items.map((i) => Math.max(0, i.est - (i.reserved ?? 0))))) : 0;
  const refuse = (code: SpendBlock, message: string, o: { est?: number; spent?: number; cap?: number; family?: CappedFamily } = {}): never => {
    throw new GateError(message, 409, { code, est: o.est ?? est, spent: o.spent ?? spent, cap: o.cap ?? policy.capCredits, ...(o.family ? { family: o.family } : {}) });
  };
  // שוטי פנים מונפשים ב-1080p בקרדיטים גם כשההפקה על אנלימיטד (כמו בלחיצה ידנית), עדיין רק בתוך התקרה
  // ליפסינק (Intone) אין לו אנלימיטד: רץ בקרדיטים רק כשהבעלים קבע לו תקרה לשוט (lipsyncCredits, רק הבעלים מעלה), ועדיין בתוך כל התקרות
  const lipsyncOk = !!input.lipsync && policy.lipsyncCredits > 0;
  if (!live || (policy.route !== 'credits' && !input.faces && !lipsyncOk)) refuse('route', `${input.what}: ההפקה הזאת לא במסלול קרדיטים, אז לא מוציאים`);
  const owners = [...new Set(input.items.map((i) => i.model ?? '').filter(isOwnerOnlyModel))];
  if (owners.length && policy.ownerOnlyModels !== 'allow') refuse('owner_model', `${input.what}: ${owners.join(', ')} רץ רק ידנית, ואין אישור להפקה הזאת`);
  if (!known) refuse('job', `${input.what}: לא ידוע כמה זה יעלה, אז לא מוציאים`, { cap: policy.maxJobCredits });
  const job = Math.max(0, ...input.items.map((i) => i.est));
  if (job > policy.maxJobCredits) refuse('job', `${input.what}: ג'וב אחד עולה ${hfCostLabel(job)}, מעל הגבול של ${policy.maxJobCredits} לג'וב`, { est: job, cap: policy.maxJobCredits });
  // תקרה לכל משפחת מודלים (Seedance, Kling, תמונה): אותו חשבון נטו כמו התקרה הכוללת, רק לשורות של המשפחה
  const extraBy = new Map<CappedFamily, number>();
  for (const i of input.items) {
    const f = modelFamily(i.model ?? '', i.kind);
    if (isCappedFamily(f)) extraBy.set(f, round2((extraBy.get(f) ?? 0) + Math.max(0, i.est - (i.reserved ?? 0))));
  }
  if (extraBy.size) {
    const famSpent = spentByFamily(ctx, projectId);
    for (const f of CAPPED_FAMILIES) {
      const add = extraBy.get(f);
      if (add === undefined) continue;
      const cap = policy.modelCaps[f];
      if (round2(famSpent[f] + add) > cap)
        refuse('family', `${input.what}: ${MODEL_FAMILY_LABELS[f]} יעלה ${hfCostLabel(add)}. על ${MODEL_FAMILY_LABELS[f]} יצאו או שמורים ${hfCostLabel(famSpent[f])} מתוך תקרה של ${hfCostLabel(cap)}`, {
          est: add,
          spent: famSpent[f],
          cap,
          family: f,
        });
    }
  }
  if (round2(spent + extra) > policy.capCredits)
    refuse('cap', `${input.what}: יעלה ${hfCostLabel(extra)}. יצאו או שמורים ${round2(spent)} מתוך תקרה של ${policy.capCredits}`);
  if (policy.dailyCredits > 0) {
    const today = spentCredits(ctx, { projectId, day: true });
    if (round2(today + extra) > policy.dailyCredits)
      refuse('daily', `${input.what}: יעלה ${hfCostLabel(extra)}. היום יצאו או שמורים ${round2(today)} מתוך ${policy.dailyCredits} ליום`, { spent: today, cap: policy.dailyCredits });
  }
}

export interface HfRunLimits {
  /** null = בלי הגבלה (הרצה שאוהד לחץ עליה) */
  maxJobCredits: number | null;
  /** כמה נשאר לפריטים של ההרצה הזו שעוד לא נוצרו; 0 = לא ליצור עוד כלום */
  capLeft: number | null;
  /** לא יורדים מתחת ליתרה הזו בחשבון */
  balanceFloor: number | null;
}

export function balanceFloor(ctx: Ctx): number {
  const v = metaGet(ctx, 'hf_balance_floor');
  const n = Number(v);
  return v !== null && v.trim() !== '' && Number.isFinite(n) && n >= 0 ? n : 1000;
}

/** הגבולות שהעובד חייב לבדוק לפני כל יצירה — מחושבים מחדש בכל דיווח */
export function runLimits(ctx: Ctx, run: Pick<RunRow, 'id' | 'project_id' | 'status' | 'autopilot_run'>): HfRunLimits {
  if (!run.autopilot_run) return { maxJobCredits: null, capLeft: null, balanceFloor: null };
  const { policy, live } = livePolicy(ctx, run.project_id, run.autopilot_run);
  const pipeline = (ctx.db.prepare('SELECT pipeline_state FROM projects WHERE id = ?').get(run.project_id) as { pipeline_state: string } | undefined)?.pipeline_state;
  const limits = { maxJobCredits: policy.maxJobCredits, balanceFloor: balanceFloor(ctx) };
  // הנפשת שוטי פנים ב-1080p יוצאת בקרדיטים גם כשההפקה על אנלימיטד — אותו חריג כמו ב-guardSpend (עדיין רק בתוך התקרה)
  const g = ctx.db.prepare('SELECT stage, faces, shot_group FROM hf_runs WHERE id = ?').get(run.id) as { stage: string; faces: number | null; shot_group: string | null } | undefined;
  const facesRun = !!g && g.stage === 'animation' && (!!g.faces || g.shot_group === 'faces');
  const lipsyncRun = !!g && g.stage === 'lipsync' && policy.lipsyncCredits > 0;
  if (!live || (policy.route !== 'credits' && !facesRun && !lipsyncRun) || pipeline !== 'active' || !RUN_ACTIVE.has(run.status)) return { ...limits, capLeft: 0 };
  const rows = ledger(ctx, { projectId: run.project_id });
  // מה ששמור לפריטים של ההרצה הזו עצמה הוא חלק ממה שנשאר לה
  const taken = rows.filter((r) => !(r.run_id === run.id && (r.status === 'queued' || r.status === 'unknown')));
  const left = policy.capCredits - sum(taken.map(amountOf));
  const today = israelDay(ctx.now());
  const leftToday = policy.dailyCredits > 0 ? policy.dailyCredits - sum(taken.filter((r) => dayOf(ctx, r) === today).map(amountOf)) : Infinity;
  // תקרת המשפחה של כל מודל שעוד מחכה בהרצה הזו (הרצה מעורבת: הצרה מביניהן)
  const families = new Set(rows.filter((r) => r.run_id === run.id && (r.status === 'queued' || r.status === 'unknown')).flatMap(rowFamilies).filter(isCappedFamily));
  const leftFamily = Math.min(Infinity, ...[...families].map((f) => policy.modelCaps[f] - sum(taken.filter((r) => rowFamilies(r).includes(f)).map(amountOf))));
  return { ...limits, capLeft: Math.max(0, round2(Math.min(left, leftToday, leftFamily))) };
}

/* ---------------- סגירה מול ראיה ---------------- */

/** התוצר של הפריט שכבר נמצא במערכת, או null */
function evidence(ctx: Ctx, r: HfItemRow, mediaId?: string): string | null {
  const free = (id: string) => !ctx.db.prepare('SELECT 1 FROM hf_run_items WHERE media_id = ? AND id != ?').get(id, r.id);
  if (mediaId) {
    const m = ctx.db.prepare("SELECT id FROM media WHERE id = ? AND project_id = ? AND kind = ? AND shot_id = ? AND status != 'failed'").get(mediaId, r.project_id, r.kind, r.shot_id) as
      | { id: string }
      | undefined;
    if (m && free(m.id)) return m.id;
  }
  if (r.provider_job_id) {
    const m = ctx.db.prepare('SELECT id FROM media WHERE project_id = ? AND kind = ? AND source_key = ?').get(r.project_id, r.kind, `hf:${r.provider_job_id}`) as { id: string } | undefined;
    if (m && free(m.id)) return m.id;
  }
  // העלאה בקרדיטים לאותו שוט מאז שהפריט נמסר, שלא שייכת לפריט או לג'וב אחר
  const rows = ctx.db
    .prepare(
      `SELECT id, source_key FROM media WHERE project_id = ? AND shot_id = ? AND kind = ? AND status != 'failed' AND created_at >= ?
         AND json_extract(params, '$.source') = 'higgsfield-credits' AND id NOT IN (SELECT media_id FROM hf_run_items WHERE media_id IS NOT NULL)
       ORDER BY created_at, version`,
    )
    .all(r.project_id, r.shot_id, r.kind, r.submitted_at ?? r.updated_at) as Array<{ id: string; source_key: string | null }>;
  const fits = rows.find((m) => {
    if (!m.source_key) return true;
    const job = m.source_key.startsWith('hf:') ? m.source_key.slice(3) : '';
    return !!job && !r.provider_job_id && !ctx.db.prepare('SELECT 1 FROM hf_run_items WHERE provider_job_id = ?').get(job);
  });
  return fits?.id ?? null;
}

/** הפריט נסגר: התוצר במערכת. מזהה הג'וב נלקח גם ממפתח ההעלאה, אם הדיווח עליו אבד */
export function markDone(ctx: Ctx, r: HfItemRow, mediaId: string | null) {
  const key = mediaId ? (ctx.db.prepare('SELECT source_key FROM media WHERE id = ?').get(mediaId) as { source_key: string | null } | undefined)?.source_key : null;
  const job = key?.startsWith('hf:') ? key.slice(3) : null;
  ctx.db
    .prepare(
      "UPDATE hf_run_items SET status = 'done', media_id = COALESCE(?, media_id), provider_job_id = COALESCE(provider_job_id, ?), error = ?, submitted_at = COALESCE(submitted_at, updated_at), updated_at = ? WHERE id = ?",
    )
    .run(mediaId, job, extraJobs(r.error), ts(ctx), r.id);
  dropSig(ctx, r.id);
}

/** אם התוצר כבר במערכת — סוגר את הפריט */
export function settle(ctx: Ctx, r: HfItemRow): boolean {
  if (r.status === 'done') return true;
  const media = evidence(ctx, r);
  if (media) markDone(ctx, r, media);
  return !!media;
}

/** ההרצה לא ממשיכה: מה שלא נמסר לעובד ודאי לא נוצר; מה שנמסר ולא דווח — אולי נוצר */
export function closeItems(ctx: Ctx, runId: string, why: string) {
  for (const r of runItems(ctx, runId)) {
    if (r.status === 'done' || r.status === 'failed') continue;
    if (r.status === 'queued' && !r.attempts) failItem(ctx, r, why);
    else if (!settle(ctx, r) && r.status === 'queued') setStatus(ctx, r.id, 'unknown', r.error || 'נמסר לעובד ולא דווח אם נוצר');
  }
}

export function failItem(ctx: Ctx, r: HfItemRow, why: string) {
  setStatus(ctx, r.id, 'failed', [priceMark(r.error), why.slice(0, 300)].filter(Boolean).join(' '));
  dropSig(ctx, r.id);
}

/** פריטים של הרצות שנגמרו, שאולי כבר נוצרו ואין להם תוצר במערכת — לפי שוט, הישן קודם */
export function unresolvedItems(ctx: Ctx, projectId: string, kind: HfItemKind): Map<string, HfItemRow[]> {
  const rows = ctx.db
    .prepare(
      `SELECT i.* FROM hf_run_items i JOIN hf_runs r ON r.id = i.run_id
       WHERE i.project_id = ? AND i.kind = ? AND r.status NOT IN ('queued','running')
         AND (i.status IN ('submitted','unknown') OR (i.status = 'queued' AND i.attempts > 0))
       ORDER BY i.provider_job_id IS NULL, i.rowid`,
    )
    .all(projectId, kind) as unknown as HfItemRow[];
  const out = new Map<string, HfItemRow[]>();
  for (const r of rows) if (!settle(ctx, r)) out.set(r.shot_id, [...(out.get(r.shot_id) ?? []), r]);
  return out;
}

/** כמה פריט לא סגור כבר תופס מהתקציב (כשההרצה שלו לא פעילה) */
export const reservedOf = (r: HfItemRow) => amountOf({ ...r, run_status: 'done' });

/* ---------------- דיווחי העובד ---------------- */

/** תקלה שלא אומרת אם הג'וב נוצר או הצליח: רשת, זמן שעבר, העלאה */
export const AMBIGUOUS = /time(d)? ?-?out|30 ?דקות|fetch failed|ECONN|ETIMEDOUT|EPIPE|socket|network|HTTP ?5\d\d|\b50[0234]\b|from-url|upload|העלא|אין מזהה|no (job )?id/i;
/** ג'ובים נוספים שנוצרו בטעות לאותו פריט — נשארים רשומים */
const extraJobs = (error: string) => (error.match(/\[\+ג'וב [^\]]+\]/g) ?? []).join(' ');
/** ליפסינק שנחסם כי המחיר האמיתי גבוה ממה שאושר לשוט: המחיר נשמר בפריט, כדי שהטייס ישאל עליו (ולא ינסה שוב באותו מחיר) */
export const LIPSYNC_PRICE_MARK = /\[lipsync_price:([\d.]+)\]/;
const priceMark = (error: string) => LIPSYNC_PRICE_MARK.exec(error)?.[0] ?? '';

/**
 * סימן חיים מהעובד. הרצה שחזרה לתור כי העובד שתק, ואף אחד לא לקח אותה בינתיים — ממשיכה אצלו.
 * claim = requeued שהעובד קיבל ב-next: אחרי שמישהו אחר לקח את ההרצה המספר כבר גבוה יותר.
 */
export function touchRun(ctx: Ctx, runId: string, claim?: number) {
  const r = runRow(ctx, runId);
  if (!r) return;
  if (r.status === 'queued' && r.started_at && r.requeued > 0 && (claim === undefined || claim === r.requeued - 1))
    ctx.db.prepare("UPDATE hf_runs SET status = 'running', beat_at = ?, requeued = requeued - 1 WHERE id = ?").run(ts(ctx), runId);
  else if (r.status === 'running') ctx.db.prepare('UPDATE hf_runs SET beat_at = ? WHERE id = ?').run(ts(ctx), runId);
}

export interface HfItemReport {
  status?: string;
  providerJobId?: unknown;
  resultUrl?: unknown;
  credits?: unknown;
  error?: unknown;
  mediaId?: unknown;
  /** requeued שהתקבל ב-next (רשות) — עובד שההרצה כבר לא שלו לא מקבל אישור ליצור */
  claim?: unknown;
  /** לפני יצירה (רשות): status=unknown + intent — השרת רושם את הכוונה ומאשר או מסרב לפי התקרה, ההרצה והג'וב הקיים */
  intent?: unknown;
}

const REPORTS = ['submitted', 'done', 'failed', 'unknown'] as const;
const cleanText = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const cleanCredits = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? round2(v) : null);

const runSummary = (ctx: Ctx, runId: string) => {
  const r = runRow(ctx, runId)!;
  return { id: r.id, status: r.status, requeued: r.requeued, ...runLimits(ctx, r) };
};

/** העובד מדווח על פריט אחד. עובדות (נוצר, נכשל, הועלה) נרשמות תמיד, גם כשההרצה כבר בוטלה */
export function reportHfItem(ctx: Ctx, runId: string, itemId: string, body: HfItemReport) {
  const refused = tx(ctx.db, () => applyReport(ctx, runId, itemId, body));
  if (refused) throw refused;
  const item = itemRow(ctx, itemId)!;
  return { item: itemView(item), run: runSummary(ctx, item.run_id) };
}

/** מחזיר שגיאה (אחרי שמה שצריך להירשם נרשם) או null */
function applyReport(ctx: Ctx, runId: string, itemId: string, body: HfItemReport): GateError | null {
  const row = itemRow(ctx, itemId);
  const run = runRow(ctx, runId);
  // פריט שעבר להרצה חדשה עדיין מקבל דיווחים מההרצה הישנה שלו
  if (!row || !run || run.project_id !== row.project_id) throw new NotFoundError('פריט בהרצה');
  const status = REPORTS.find((s) => s === body.status);
  if (!status) throw new GateError('מצב פריט לא מוכר', 400);
  const claim = typeof body.claim === 'number' ? body.claim : undefined;
  if (row.run_id === runId) touchRun(ctx, runId, claim);
  const job = cleanText(body.providerJobId, 200);
  const price = cleanCredits(body.credits);
  const at = ts(ctx);

  if (job) {
    const other = ctx.db.prepare('SELECT id FROM hf_run_items WHERE provider_job_id = ? AND id != ?').get(job, itemId) as { id: string } | undefined;
    if (other) return new GateError("הג'וב הזה כבר רשום לפריט אחר", 409, { code: 'job_taken', itemId: other.id });
    if (row.provider_job_id && row.provider_job_id !== job) {
      // שני ג'ובים לאותו פריט: השני כבר עולה כסף ולכן נספר, אבל ממשיכים עם הראשון
      if (!row.error.includes(job))
        ctx.db
          .prepare('UPDATE hf_run_items SET credits = ?, error = ? WHERE id = ?')
          .run(round2((row.credits ?? row.est_credits) + (price ?? row.est_credits)), `${row.error} [+ג'וב ${job}]`.trim(), itemId);
      stopIfOverCap(ctx, row.run_id);
      return new GateError("לפריט הזה כבר יש ג'וב אחר", 409, { code: 'job_conflict', providerJobId: row.provider_job_id });
    }
  }

  if (body.intent === true) {
    if (status !== 'unknown') throw new GateError('כוונה ליצור נרשמת רק עם status=unknown', 400);
    const no = intentBlock(ctx, row, runId, claim, price);
    if (no) {
      if (no.data?.code === 'lipsync_price')
        ctx.db.prepare('UPDATE hf_run_items SET error = ? WHERE id = ?').run(`${extraJobs(row.error)} [lipsync_price:${no.data.est}]`.trim(), itemId);
      return no;
    }
    ctx.db
      .prepare("UPDATE hf_run_items SET status = 'unknown', est_credits = ?, error = ?, submitted_at = COALESCE(submitted_at, ?), updated_at = ? WHERE id = ?")
      .run(Math.max(row.est_credits, price ?? 0), extraJobs(row.error), at, at, itemId);
    return null;
  }

  if (row.status === 'done') {
    ctx.db.prepare('UPDATE hf_run_items SET provider_job_id = COALESCE(provider_job_id, ?), credits = COALESCE(?, credits) WHERE id = ?').run(job || null, price, itemId);
    stopIfOverCap(ctx, row.run_id);
    return null;
  }

  const id = row.provider_job_id ?? (job || null);
  const error = cleanText(body.error, 300);
  const open: HfItemStatus = id ? 'submitted' : 'unknown';
  if (status === 'done') {
    const media = evidence(ctx, { ...row, provider_job_id: id }, cleanText(body.mediaId, 80) || undefined);
    save(ctx, row, { status: open, id, price, at, url: cleanText(body.resultUrl, 2000), error: media ? '' : 'התוצר מוכן אבל עוד לא הועלה למערכת' });
    if (media) markDone(ctx, itemRow(ctx, itemId)!, media);
  } else if (status === 'failed') {
    // תקלת רשת או זמן לא אומרת שהג'וב נכשל: משאירים פתוח לבדיקה אחת נוספת, ורק אז מקבלים את הכישלון
    const unclear = AMBIGUOUS.test(error) && row.attempts <= 1 && (!!id || row.status === 'unknown');
    if (unclear) save(ctx, row, { status: open, id, price, at, error });
    else {
      const kept = extraJobs(row.error);
      ctx.db
        .prepare("UPDATE hf_run_items SET status = 'failed', provider_job_id = ?, credits = ?, error = ?, updated_at = ? WHERE id = ?")
        .run(id, price || (kept ? row.credits : null), [kept, priceMark(row.error), error].filter(Boolean).join(' ').trim(), at, itemId);
      dropSig(ctx, itemId);
    }
  } else {
    const text = error || (status === 'submitted' && !id ? "נשלח בלי מזהה ג'וב" : '');
    save(ctx, row, { status: open, id, price, at, url: cleanText(body.resultUrl, 2000), error: text });
  }
  ctx.db.prepare("UPDATE hf_runs SET done = (SELECT COUNT(*) FROM hf_run_items WHERE run_id = ? AND status = 'done') WHERE id = ?").run(row.run_id, row.run_id);
  stopIfOverCap(ctx, row.run_id);
  return null;
}

/** פריט פתוח (נשלח / לא ידוע). submitted_at = הרגע הראשון שבו הג'וב יכול היה להיווצר, כדי שהחיפוש יתחיל ממנו */
function save(ctx: Ctx, row: HfItemRow, o: { status: HfItemStatus; id: string | null; price: number | null; at: string; url?: string; error: string }) {
  const since = o.status === 'unknown' && row.attempts > 0 ? row.updated_at : o.at;
  ctx.db
    .prepare(
      'UPDATE hf_run_items SET status = ?, provider_job_id = ?, result_url = COALESCE(?, result_url), credits = COALESCE(?, credits), error = ?, submitted_at = COALESCE(submitted_at, ?), updated_at = ? WHERE id = ?',
    )
    .run(o.status, o.id, o.url || null, o.price, [extraJobs(row.error), priceMark(row.error), o.error].filter(Boolean).join(' ').trim(), since, o.at, row.id);
}

/** מותר ליצור את הפריט עכשיו? */
function intentBlock(ctx: Ctx, row: HfItemRow, runId: string, claim: number | undefined, price: number | null): GateError | null {
  const no = (code: string, message: string, data: Record<string, unknown> = {}) => new GateError(message, 409, { code, ...data });
  if (row.run_id !== runId) return no('moved', 'הפריט עבר להרצה חדשה');
  if (row.status === 'done') return no('already_done', 'לפריט הזה כבר יש תוצר');
  if (row.provider_job_id) return no('already_submitted', 'הפריט כבר נשלח', { providerJobId: row.provider_job_id });
  const run = runRow(ctx, runId)!;
  if (run.status !== 'running') return no(`run_${run.status}`, 'ההרצה לא פעילה');
  if (claim !== undefined && claim !== run.requeued) return no('stale_claim', 'ההרצה נמסרה מחדש לעובד אחר');
  if (!run.autopilot_run) return null;
  const limits = runLimits(ctx, run);
  const cost = price ?? row.est_credits;
  // ליפסינק: המחיר האמיתי (מ-generate cost) לא עובר את מה שאושר לשוט
  if (run.stage === 'lipsync' && cost > row.est_credits + 0.01)
    return no('lipsync_price', `הליפסינק עולה ${hfCostLabel(cost)}, מעל מה שאושר לשוט (${hfCostLabel(row.est_credits)})`, { est: cost, cap: row.est_credits });
  if (cost > limits.maxJobCredits!) return no('job', `הג'וב עולה ${hfCostLabel(cost)}, מעל הגבול של ${limits.maxJobCredits}`, { est: cost, cap: limits.maxJobCredits });
  // פריטים אחרים שאולי בדרך: התקציב שלהם תפוס עד שיתברר
  const flying = sum(
    runItems(ctx, runId)
      .filter((i) => i.id !== row.id && i.status === 'unknown')
      .map(reservedOf),
  );
  if (cost > round2(limits.capLeft! - flying)) return no('cap', `נשארו ${Math.max(0, round2(limits.capLeft! - flying))} קרדיטים והג'וב עולה ${hfCostLabel(cost)}`, { est: cost, capLeft: limits.capLeft });
  return null;
}

/** העלות בפועל עברה את התקרה (למשל המחיר עלה אצל הספק): לא יוצרים עוד כלום בהרצה */
function stopIfOverCap(ctx: Ctx, runId: string) {
  const run = runRow(ctx, runId);
  if (!run?.autopilot_run || !RUN_ACTIVE.has(run.status)) return;
  const { policy, live } = livePolicy(ctx, run.project_id, run.autopilot_run);
  if (!live || !runItems(ctx, runId).some((i) => i.status === 'queued')) return;
  const spent = round2(
    sum(
      ledger(ctx, { projectId: run.project_id })
        .filter((r) => !(r.run_id === runId && r.status === 'queued'))
        .map(amountOf),
    ),
  );
  if (spent <= policy.capCredits + 0.01) return;
  const why = `נעצר: יצאו בפועל ${spent} קרדיטים, מעל התקרה של ${policy.capCredits}`;
  ctx.db.prepare("UPDATE hf_runs SET status = 'cancelled', error = ?, finished_at = ? WHERE id = ?").run(why, ts(ctx), runId);
  closeItems(ctx, runId, why);
  emit(ctx, { projectId: run.project_id, type: 'project.progress', actor: 'היגספילד', message: `✗ ההרצה בהיגספילד ${why}`, payload: { hfRun: runId, status: 'cancelled' } });
}
