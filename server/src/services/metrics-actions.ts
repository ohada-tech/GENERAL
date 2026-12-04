/**
 * ההתערבויות: כל פעולה של אדם פעם אחת, עם מי שעשה אותה.
 * מאז שיש יומן פעולות סופרים רק ממנו; לפני כן (או אחרי שהיומן נוקה) מהאירועים שנרשמו בשם הבעלים.
 */
import { AUTOPILOT_ACTOR } from '../context.js';
import { answered, payloadOf, rows, type Data, type Ev, type Scope, type Who } from './metrics-data.js';
import { EDIT_KINDS, eventKind, rankOf, type ActionKind } from './metrics-kinds.js';

export interface Action {
  at: string;
  project: string | null;
  who: Who;
  kind: ActionKind;
}

/** לחיצה כפולה / שליחה חוזרת */
const REPEAT_MS = 3_000;
/** שמירות של אותו דבר ברצף הן עריכה אחת */
const EDIT_MS = 600_000;
/** גרירה של כמה קבצים נשלחת כבקשה לכל קובץ, ואחריה הצמדה לשוט */
const UPLOAD_MS = 5_000;
const ATTACH_MS = 15_000;
/** באירועים ישנים: אירועים צמודים הם לחיצה אחת (אישור כל השוטים, בחירת גרסה סופית) */
const BURST_MS = 2_000;

/** נכון כשאותו מפתח כבר הופיע בתוך החלון; כל חזרה מאריכה אותו */
function repeats() {
  const last = new Map<string, number>();
  return (key: string, t: number, ms: number) => {
    const prev = last.get(key);
    last.set(key, t);
    return prev !== undefined && t - prev <= ms;
  };
}

/** האפיון הוא קלט: מילוי שלו לפני שהושלם הוא לא התערבות */
const afterBrief = (d: Data, project: string | null, at: string) => {
  const done = project ? d.briefDone.get(project) : undefined;
  return !!done && at > done;
};

/** מה שעובד מקומי (משימת Claude, הרצת היגספילד) עושה עם מפתח המפעיל: העלאות, רפרנסים, תמונה לשוט, הגשת עריכה */
const WORKER_KINDS: ReadonlySet<ActionKind> = new Set(['upload', 'refs', 'storyboard', 'run', 'external', 'other']);
const WORKER_GRACE_MS = 120_000;

/** החלונות שבהם עובד מקומי רץ על הפרויקט — בקשות של מפתח המפעיל בתוכם הן העבודה שלו, לא של אדם */
function workerWindows(s: Scope): Map<string, Array<[number, number]>> {
  const out = new Map<string, Array<[number, number]>>();
  for (const table of ['agent_tasks', 'hf_runs']) {
    for (const r of rows<{ project_id: string; a: string; b: string | null }>(s, `SELECT project_id, started_at AS a, COALESCE(finished_at, beat_at) AS b FROM ${table}`, { where: 'started_at IS NOT NULL' })) {
      const w: [number, number] = [Date.parse(r.a) - WORKER_GRACE_MS, r.b ? Date.parse(r.b) + WORKER_GRACE_MS : s.nowMs];
      const list = out.get(r.project_id);
      if (list) list.push(w);
      else out.set(r.project_id, [w]);
    }
  }
  return out;
}

function fromLog(s: Scope, d: Data): Action[] {
  const again = repeats();
  const uploads = new Map<string, number>();
  const workers = d.log.some((r) => r.actor === 'operator') ? workerWindows(s) : new Map<string, Array<[number, number]>>();
  const byWorker = (r: (typeof d.log)[number]) =>
    r.actor === 'operator' && WORKER_KINDS.has(r.kind) && !!r.project && !!workers.get(r.project)?.some(([a, b]) => r.t >= a && r.t <= b);
  const out: Action[] = [];
  for (const r of d.log) {
    if (r.kind === 'brief' && !afterBrief(d, r.project, r.at)) continue;
    if (byWorker(r)) continue;
    const base = `${r.actor}|${r.project}`;
    const upload = r.kind === 'upload';
    const key = upload ? `${base}|upload` : `${base}|${r.method} ${r.route}|${r.ref}`;
    const repeated = again(key, r.t, upload ? UPLOAD_MS : EDIT_KINDS.has(r.kind) ? EDIT_MS : REPEAT_MS);
    if (upload) uploads.set(base, r.t);
    const attach = r.method === 'PATCH' && r.route === '/api/shots/:sid' && r.t - (uploads.get(base) ?? -Infinity) <= ATTACH_MS;
    if (!repeated && !attach) out.push({ at: r.at, project: r.project, who: r.actor, kind: r.kind });
  }
  return out;
}

/** הרצות שהמערכת שלחה לבד בהמשך לפעולה קודמת (תמונה חדשה לשוט שתוקן) או שהטייס ביקש — נרשמו בשם הבעלים, ולא הוא ביקש */
const CHAINED_NOTES = ['השוטים תוקנו בסטורי בורד — צור תמונה חדשה מהפרומפט המתוקן', 'השוטים תוקנו לפי ההערות — תמונה חדשה לסטורי בורד'];
function automaticRuns(s: Scope): Set<string> {
  const tasks = rows<{ id: string; note: string; requested_by: string; autopilot_run: string | null }>(s, 'SELECT id, note, requested_by, autopilot_run FROM agent_tasks');
  const runs = rows<{ id: string; note?: string; requested_by: string; autopilot_run: string | null }>(s, 'SELECT id, requested_by, autopilot_run FROM hf_runs');
  return new Set([...tasks, ...runs].filter((r) => r.autopilot_run || r.requested_by === AUTOPILOT_ACTOR || CHAINED_NOTES.includes(r.note ?? '')).map((r) => r.id));
}

/** מה נערך, כדי שכמה שמירות של אותו דבר ייספרו כעריכה אחת */
function editRef(e: Ev, kind: ActionKind): string {
  const p = payloadOf(e);
  if (kind === 'storyboard') return String(p.shotId ?? '');
  if (kind === 'script') return e.type === 'script.version_saved' ? '' : String(p.scriptVersionId ?? '');
  return '';
}

function fromEvents(s: Scope, d: Data): Action[] {
  const auto = automaticRuns(s);
  type Burst = { at: string; t: number; project: string | null; kind: ActionKind; ref: string };
  const open = new Map<string | null, Burst>();
  const bursts: Burst[] = [];
  for (const e of d.events) {
    if (s.cutoff && e.created_at >= s.cutoff) break;
    // סבב תיקונים נרשם בשם המקור של ההערות, לא בשם מי שפתח אותו
    const mine = s.isOwner(e.actor);
    if (!mine && (e.type !== 'project.progress' || e.actor === AUTOPILOT_ACTOR)) continue;
    const p = payloadOf(e);
    const kind = eventKind(e.type, p);
    if (!kind || (!mine && kind !== 'revision')) continue;
    if (kind === 'brief' && !afterBrief(d, e.project_id, e.created_at)) continue;
    if (auto.has(p.agentTask ?? p.hfRun)) continue;
    const t = Date.parse(e.created_at);
    const cur = open.get(e.project_id);
    if (cur && t - cur.t <= BURST_MS) {
      cur.t = t;
      if (rankOf(kind) < rankOf(cur.kind)) Object.assign(cur, { kind, ref: editRef(e, kind) });
      continue;
    }
    const next: Burst = { at: e.created_at, t, project: e.project_id, kind, ref: editRef(e, kind) };
    open.set(e.project_id, next);
    bursts.push(next);
  }
  const again = repeats();
  return bursts
    .filter((b) => !EDIT_KINDS.has(b.kind) || !again(`${b.project}|${b.kind}|${b.ref}`, Date.parse(b.at), EDIT_MS))
    .map((b) => ({ at: b.at, project: b.project, who: 'unknown' as const, kind: b.kind }));
}

/** תשובה לטייס נספרת מטבלת ההחלטות (פעם אחת, גם אם נשלחה פעמיים), ולא מהבקשה */
function fromAnswers(d: Data): Action[] {
  const again = repeats();
  return d.decisions
    .filter(answered)
    .sort((a, b) => (a.answered_at! < b.answered_at! ? -1 : 1))
    .filter((x) => !again(`${x.run_id}|${x.key}|${x.chosen}`, Date.parse(x.answered_at!), REPEAT_MS))
    .map((x) => ({ at: x.answered_at!, project: x.project_id, who: x.by_whom as Who, kind: 'answer' as const }));
}

/** לפי סדר הזמן, כולל מה שלפני הטווח (קבלה בפעם הראשונה צריכה את ההיסטוריה); הטווח מסונן אצל הקורא */
export function humanActions(s: Scope, d: Data): Action[] {
  return [...fromEvents(s, d), ...fromLog(s, d), ...fromAnswers(d)].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}
