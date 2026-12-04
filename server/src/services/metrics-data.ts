/** הנתונים שמהם נגזרים המדדים: הטווח, האירועים, יומן הפעולות, התוצרים ושעון ישראל. קריאה בלבד. */
import { AUTOPILOT_ACTOR, NotFoundError, type Ctx } from '../context.js';
import { parse } from '../db/db.js';
import { getProject } from '../db/repo.js';
import { EVENT_TYPES, JOB_TYPES, NOTE_KINDS, routeKind, type ActionKind } from './metrics-kinds.js';

export const DAY = 86_400_000;
export const HOUR = 3_600_000;
/** טווח הסטודיו. פרויקט נמדד מההתחלה */
const WINDOW_DAYS = 90;

/** owner = הבעלים בדפדפן · operator = סשן עם מפתח מפעיל · unknown = נרשם בשם הבעלים לפני שהיה יומן פעולות (הוא או סשן בשמו) */
export type Who = 'owner' | 'operator' | 'unknown';

export interface Scope {
  ctx: Ctx;
  pid: string | null;
  from: string;
  now: string;
  nowMs: number;
  /** מתי התחיל יומן הפעולות; לפני כן לא ידוע מי פעל בשם הבעלים. null = אין עדיין */
  since: string | null;
  /** הפעולה הראשונה ביומן נרשמת שנייה אחרי האירוע שלה — האירוע הזה כבר לא "ישן" */
  cutoff: string | null;
  isOwner(actor: string): boolean;
}

export const iso = (t: number) => new Date(t).toISOString();

export function makeScope(ctx: Ctx, projectId?: string): Scope {
  if (projectId !== undefined && !getProject(ctx.db, projectId)) throw new NotFoundError('פרויקט');
  const nowMs = ctx.now().getTime();
  const since = (ctx.db.prepare('SELECT MIN(at) AS at FROM action_log').get() as { at: string | null }).at;
  const names = new Set([ctx.config.ownerName, 'אוהד', 'Ohad']);
  names.delete(AUTOPILOT_ACTOR);
  return {
    ctx,
    pid: projectId ?? null,
    from: projectId === undefined ? iso(nowMs - WINDOW_DAYS * DAY) : '',
    now: iso(nowMs),
    nowMs,
    since,
    cutoff: since && iso(Date.parse(since) - 10_000),
    isOwner: (actor) => names.has(actor),
  };
}

/** שורות של הפרויקט (או של כל הסטודיו), בלי סינון לפי זמן */
export function rows<T>(s: Scope, select: string, opts: { where?: string; order?: string; col?: string } = {}): T[] {
  const cond = [s.pid ? `${opts.col ?? 'project_id'} = ?` : '', opts.where ?? ''].filter(Boolean);
  const sql = `${select}${cond.length ? ` WHERE ${cond.join(' AND ')}` : ''}${opts.order ? ` ORDER BY ${opts.order}` : ''}`;
  return s.ctx.db.prepare(sql).all(...(s.pid ? [s.pid] : [])) as T[];
}

const asObj = (v: unknown): Record<string, any> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : {});
export const asList = <T = Record<string, any>>(raw: string): T[] => {
  const v = parse<unknown>(raw, []);
  return Array.isArray(v) ? (v.filter(Boolean) as T[]) : [];
};
/** השוואת טקסט של הערות: רווחים, שורות ואותיות גדולות לא משנים */
export const norm = (v: unknown) => String(v ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

/* ---------- אירועים ---------- */

export interface Ev {
  id: string;
  project_id: string | null;
  type: string;
  actor: string;
  message: string;
  payload: string;
  created_at: string;
  p?: Record<string, any>;
}
export const payloadOf = (e: Ev) => (e.p ??= asObj(parse<unknown>(e.payload, {})));

const marks = (xs: string[]) => xs.map(() => '?').join(',');
const PROGRESS_FLAGS = ['attention', 'delivered', 'revision', 'batch', 'hfRun', 'agentTask'];

/** רק אירועים שמדד כלשהו צריך: בלי דיווחי עובדים, תוצרים של מכונה וטקסט חופשי */
function loadEvents(s: Scope): Ev[] {
  const sql = `SELECT id, project_id, type, actor, CASE WHEN type = 'media.regenerate' THEN message ELSE '' END AS message, payload, created_at
    FROM events WHERE ${s.pid ? 'project_id = ? AND ' : ''}(
      type IN (${marks(EVENT_TYPES)})
      OR (type = 'media.ready' AND payload LIKE '%"source":"manual"%')
      OR (type = 'job.queued' AND (${JOB_TYPES.map((t) => `payload LIKE '%"jobType":"${t}"%'`).join(' OR ')}))
      OR (type = 'project.progress' AND (${PROGRESS_FLAGS.map((f) => `payload LIKE '%"${f}":%'`).join(' OR ')}))
    ) ORDER BY created_at, rowid`;
  return s.ctx.db.prepare(sql).all(...(s.pid ? [s.pid] : []), ...EVENT_TYPES) as unknown as Ev[];
}

/* ---------- יומן הפעולות ---------- */

export interface LogRow {
  at: string;
  t: number;
  actor: 'owner' | 'operator';
  method: string;
  route: string;
  project: string | null;
  ref: string;
  kind: ActionKind;
}

function loadLog(s: Scope, events: Ev[]): LogRow[] {
  if (!s.since) return [];
  const raw = s.ctx.db
    .prepare(
      `SELECT a.at, a.actor, a.method, a.route, a.ref, COALESCE(a.project_id,
         (SELECT project_id FROM refs WHERE id = a.ref), (SELECT project_id FROM revision_rounds WHERE id = a.ref),
         (SELECT project_id FROM edit_runs WHERE id = a.ref), (SELECT project_id FROM agent_tasks WHERE id = a.ref)) AS project
       FROM action_log a WHERE ${s.pid ? '(a.project_id = ? OR a.project_id IS NULL)' : 'a.at >= ?'} ORDER BY a.at, a.rowid`,
    )
    .all(s.pid ?? s.from) as Array<Omit<LogRow, 't' | 'kind'>>;
  // שוט שנמחק כבר לא קיים כשהבקשה נרשמת, ולכן הפרויקט שלה נלקח מהאירוע
  const deleted = new Map(events.filter((e) => e.type === 'shot.deleted').map((e) => [payloadOf(e).shotId as string, e.project_id]));
  const out: LogRow[] = [];
  for (const r of raw) {
    const kind = routeKind(r.method, r.route);
    if (!kind) continue;
    const project = r.project ?? deleted.get(r.ref) ?? null;
    if (s.pid && project !== s.pid) continue;
    out.push({ ...r, project, kind, t: Date.parse(r.at), actor: r.actor === 'operator' ? 'operator' : 'owner' });
  }
  return out;
}

/** מי כתב הערה שנשמרה ברגע הזה: לפי הבקשה הקרובה ביותר ביומן (היא נרשמת אחרי שהפקודה נגמרת) */
function attribution(s: Scope, log: LogRow[]) {
  const byProject = new Map<string | null, LogRow[]>();
  for (const r of log) {
    if (!NOTE_KINDS.has(r.kind)) continue;
    const list = byProject.get(r.project);
    if (list) list.push(r);
    else byProject.set(r.project, [r]);
  }
  return (project: string | null, at: string): Who => {
    if (!s.cutoff || at < s.cutoff) return 'unknown';
    const t = Date.parse(at);
    let best: LogRow | null = null;
    for (const list of [byProject.get(project), project ? byProject.get(null) : undefined]) {
      for (const r of list ?? []) if (r.t >= t - 1000 && r.t <= t + 60_000 && (!best || Math.abs(r.t - t) < Math.abs(best.t - t))) best = r;
      if (best) break;
    }
    return best?.actor ?? 'unknown';
  };
}

/* ---------- תוצרים והחלטות ---------- */

export interface Take {
  id: string;
  project_id: string;
  shot_id: string | null;
  kind: string;
  version: number;
  status: string;
  note: string;
  params: string;
  created_at: string;
  updated_at: string;
  parsed?: Record<string, any>;
}
export const paramsOf = (m: Take) => (m.parsed ??= asObj(parse<unknown>(m.params, {})));
export const qaFailed = (m: Take) => asObj(paramsOf(m).qa).verdict === 'fail';
/** הערות שבדיקת האיכות כתבה על הטייק — בקשת תיקון עם הטקסט הזה היא של הבדיקה, לא של הבעלים */
export function qaNotes(m: Take): string[] {
  const { qa, qaHistory } = paramsOf(m);
  return [qa, ...(Array.isArray(qaHistory) ? qaHistory : [])].map((q) => norm(asObj(q).note)).filter(Boolean);
}

export interface DecisionRow {
  id: string;
  run_id: string;
  project_id: string;
  key: string;
  gate: string;
  type: string;
  recommended: string;
  chosen: string;
  by_whom: string;
  chips: string;
  note: string;
  agreed: number | null;
  critical: number;
  asked_at: string;
  answered_at: string | null;
}
export const answered = (d: DecisionRow) => !!d.answered_at && (d.by_whom === 'owner' || d.by_whom === 'operator');
/** הבעלים בחר במה שהומלץ; null = אין המלצה להשוות אליה */
export const agreedWith = (d: DecisionRow): boolean | null =>
  d.agreed === null || d.agreed === undefined ? (d.recommended && d.chosen ? d.recommended === d.chosen : null) : !!d.agreed;
/** תשובה שיש בה הערת תיקון (טקסט או סיבה בלחיצה) */
export const hasNote = (d: DecisionRow) => !!d.note.trim() || asList<string>(d.chips).length > 0;

export interface Data {
  events: Ev[];
  log: LogRow[];
  takes: Take[];
  takeById: Map<string, Take>;
  decisions: DecisionRow[];
  /** הרגע שבו האפיון הושלם לראשונה */
  briefDone: Map<string, string>;
  who(project: string | null, at: string): Who;
  /** הטייס מבצע עכשיו את מה שהבעלים ענה — הפעולה שלו היא המשך של ההערה, לא תיקון עצמי */
  afterAnswer(project: string | null, at: string): boolean;
}

/** כמה זמן אחרי תשובה של הבעלים פעולות התיקון של הטייס עוד נחשבות ביצוע שלה */
const ANSWER_MS = 180_000;

export function loadData(s: Scope): Data {
  const events = loadEvents(s);
  const log = loadLog(s, events);
  const takes = rows<Take>(s, 'SELECT id, project_id, shot_id, kind, version, status, note, params, created_at, updated_at FROM media', { order: 'created_at, rowid' });
  const decisions = rows<DecisionRow>(
    s,
    'SELECT id, run_id, project_id, key, gate, type, recommended, chosen, by_whom, chips, note, agreed, critical, asked_at, answered_at FROM autopilot_decisions',
    { order: 'asked_at, rowid' },
  );
  const briefDone = new Map<string, string>();
  for (const e of events) if (e.type === 'brief.completed' && e.project_id && !briefDone.has(e.project_id)) briefDone.set(e.project_id, e.created_at);
  for (const p of rows<{ id: string; at: string }>(s, 'SELECT id, brief_completed_at AS at FROM projects', { where: 'brief_completed_at IS NOT NULL', col: 'id' }))
    if (!briefDone.has(p.id)) briefDone.set(p.id, p.at);
  const answers = new Map<string, number[]>();
  for (const d of decisions) {
    if (!answered(d) || (!hasNote(d) && agreedWith(d) !== false)) continue;
    answers.set(d.project_id, [...(answers.get(d.project_id) ?? []), Date.parse(d.answered_at!)]);
  }
  return {
    events,
    log,
    takes,
    takeById: new Map(takes.map((m) => [m.id, m])),
    decisions,
    briefDone,
    who: attribution(s, log),
    afterAnswer: (project, at) => {
      const list = project ? answers.get(project) : undefined;
      if (!list) return false;
      const t = Date.parse(at);
      return list.some((a) => t >= a - 1000 && t <= a + ANSWER_MS);
    },
  };
}

/* ---------- שעון ישראל ---------- */

const IL = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
/** הזמן המקומי כאילו הוא UTC — כך אפשר לחשב תאריכים בלי אזור זמן */
function ilWall(t: number): number {
  const p = Object.fromEntries(IL.formatToParts(new Date(t)).map((x) => [x.type, Number(x.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
}
const hourCache = new Map<number, number>();
/** השעה בישראל. ההפרש מ-UTC הוא שעות שלמות, ולכן מספיק לזכור תשובה אחת לכל שעה */
export function ilHour(t: number): number {
  const bucket = Math.floor(t / HOUR);
  let h = hourCache.get(bucket);
  if (h === undefined) {
    h = new Date(ilWall(bucket * HOUR)).getUTCHours();
    if (hourCache.size > 20_000) hourCache.clear();
    hourCache.set(bucket, h);
  }
  return h;
}

/** n השבועות האחרונים (ראשון עד שבת בישראל), מהישן לחדש */
export function lastWeeks(nowMs: number, n: number): Array<{ week: string; from: string; to: string }> {
  const wall = new Date(ilWall(nowMs));
  const sunday = Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate() - wall.getUTCDay());
  const start = (back: number) => {
    const local = sunday - back * 7 * DAY;
    // חצות מקומית ברגע אמיתי: מתקנים לפי ההפרש שבתוקף באותו לילה (שעון קיץ / חורף)
    let t = local;
    for (let i = 0; i < 2; i++) t = local - (ilWall(t) - t);
    return { week: iso(local).slice(0, 10), at: iso(t) };
  };
  return Array.from({ length: n }, (_, i) => {
    const a = start(n - 1 - i);
    return { week: a.week, from: a.at, to: start(n - 2 - i).at };
  });
}
