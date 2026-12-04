/**
 * המדדים שלפיהם נמדדת ההתקדמות לסרטון בלחיצת כפתור — ולפיהם אוהד מחליט אם תחנה יכולה להפוך לאוטומטית.
 * לכן הם חייבים להיות ישרים: אין נתון = null, כל פעולה נספרת פעם אחת, ומי שפעל (אוהד, סשן, הטייס, הלקוח) נשמר בנפרד.
 * פרויקט = מההתחלה. בלי פרויקט = כל הסטודיו ב-90 הימים האחרונים. מגמה: 12 השבועות האחרונים.
 */
import { AUTOPILOT_STEP_LABELS, AUTOPILOT_STOPS, HF_CREDIT_USD, type AutonomyMetrics, type GateAgreement } from '@apos/shared';
import type { Ctx } from '../context.js';
import { humanActions, type Action } from './metrics-actions.js';
import { agreedWith, answered, HOUR, ilHour, lastWeeks, loadData, makeScope, payloadOf, rows, type Data, type DecisionRow, type Scope, type Who } from './metrics-data.js';
import { ACTION_LABELS, shotEdit, type ActionKind } from './metrics-kinds.js';
import { AREA_LABELS, collectNotes, type Area, type Note, type Notes } from './metrics-notes.js';

/** מי פעל — פירוק של ההתערבויות וההערות (unknown = נרשם בשם הבעלים לפני שהיה יומן פעולות: הוא או סשן בשמו) */
export type WhoCount = Record<Who, number>;
export type AutonomyDetail = AutonomyMetrics & { by: { interventions: WhoCount; corrections: WhoCount } };

const r1 = (n: number) => Math.round(n * 10) / 10;
const r2 = (n: number) => Math.round(n * 100) / 100;
const byTime = <T extends { at: string }>(a: T, b: T) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0);
const push = <K, V>(m: Map<K, V[]>, k: K, v: V) => {
  const list = m.get(k);
  if (list) list.push(v);
  else m.set(k, [v]);
};
function whoCount(xs: Array<{ who: string }>): WhoCount {
  const c: WhoCount = { owner: 0, operator: 0, unknown: 0 };
  for (const x of xs) if (x.who in c) c[x.who as Who]++;
  return c;
}
function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const v = [...xs].sort((a, b) => a - b);
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

export function autonomyMetrics(ctx: Ctx, projectId?: string): AutonomyDetail {
  const s = makeScope(ctx, projectId);
  const d = loadData(s);
  const inRange = <T extends { at: string }>(x: T) => x.at >= s.from && x.at <= s.now;
  const allActs = humanActions(s, d);
  const notes = collectNotes(s, d);
  const acts = allActs.filter(inRange);
  const human = notes.list.filter((n) => n.who !== 'client' && inRange(n));
  const fromClient = notes.list.filter((n) => n.who === 'client' && inRange(n));
  const stops = loadStops(s, d);
  const inStops = stops.filter(inRange);
  const delivered = rows<{ id: string; at: string }>(s, 'SELECT id, delivered_at AS at FROM projects', { where: "delivered_at IS NOT NULL AND delivered_at > ''", col: 'id' });
  const spend = credits(s);
  return {
    interventions: acts.length,
    byKind: byKind(acts),
    corrections: human.length,
    clientCorrections: fromClient.length,
    selfFixes: notes.selfFixes,
    leadHours: leadHours(s, d, delivered),
    workHours: workHours(s),
    credits: r2(spend),
    usd: r2(spend * HF_CREDIT_USD),
    firstPass: firstPass(s, d, notes, allActs),
    qualityScore: qualityScore(s),
    autopilot: autopilotStats(s, d),
    stops: inStops.length,
    blockedHours: blockedHours(s, stops),
    nightStops: inStops.filter((x) => ilHour(Date.parse(x.at)) < 8).length,
    repeatCorrections: repeatCorrections(s),
    gates: gates(d),
    trend: trend(s, acts, human, inStops, delivered),
    by: { interventions: whoCount(acts), corrections: whoCount(human) },
  };
}

function byKind(acts: Action[]): AutonomyMetrics['byKind'] {
  const c = new Map<ActionKind, number>();
  for (const a of acts) c.set(a.kind, (c.get(a.kind) ?? 0) + 1);
  return [...c.entries()].sort((a, b) => b[1] - a[1]).map(([kind, count]) => ({ kind, label: ACTION_LABELS[kind], count }));
}

/* ---------- עצירות: "מחכה לך" ושאלות של הטייס ---------- */

interface Stop {
  at: string;
  /** מתי נפתר; null = עדיין מחכה */
  end: string | null;
  project: string | null;
}

/** שאלה של הטייס ששלחה גם "מחכה לך" היא עצירה אחת */
const SAME_STOP_MS = 120_000;

function loadStops(s: Scope, d: Data): Stop[] {
  // שאלה שנשאלה שוב (אחרי הפעלה מחדש) היא אותה עצירה, עד התשובה האחרונה
  const asked = new Map<string, Stop & { open: boolean }>();
  for (const x of d.decisions) {
    const k = `${x.run_id}|${x.key}`;
    const cur = asked.get(k);
    if (!cur) asked.set(k, { at: x.asked_at, end: x.answered_at, project: x.project_id, open: !x.answered_at });
    else {
      cur.open ||= !x.answered_at;
      if (x.answered_at && (!cur.end || x.answered_at > cur.end)) cur.end = x.answered_at;
    }
  }
  const out: Stop[] = [...asked.values()].map((x) => ({ at: x.at, end: x.open ? null : x.end, project: x.project }));
  const questions = new Map<string, number[]>();
  for (const x of out) if (x.project) push(questions, x.project, Date.parse(x.at));
  const attention = rows<{ project_id: string | null; created_at: string; read_at: string | null }>(s, 'SELECT project_id, created_at, read_at FROM notifications', {
    where: "dedupe_key LIKE 'attention:%'",
    order: 'created_at',
  });
  for (const n of attention) {
    const t = Date.parse(n.created_at);
    if (n.project_id && questions.get(n.project_id)?.some((q) => Math.abs(q - t) <= SAME_STOP_MS)) continue;
    out.push({ at: n.created_at, end: n.read_at, project: n.project_id });
  }
  return out.sort(byTime);
}

/** שעות שבהן פרויקט חיכה — איחוד של העצירות שלו, כך ששעה שבה חיכו שתי שאלות נספרת פעם אחת */
function blockedHours(s: Scope, stops: Stop[]): number {
  const from = s.from ? Date.parse(s.from) : -Infinity;
  const byProject = new Map<string | null, Array<[number, number]>>();
  for (const x of stops) {
    const a = Math.max(Date.parse(x.at), from);
    const b = Math.min(x.end ? Date.parse(x.end) : s.nowMs, s.nowMs);
    if (b > a) push(byProject, x.project, [a, b] as [number, number]);
  }
  let total = 0;
  for (const list of byProject.values()) {
    list.sort((p, q) => p[0] - q[0]);
    let [a, b] = list[0];
    for (const [c, e] of list.slice(1)) {
      if (c > b) {
        total += b - a;
        [a, b] = [c, e];
      } else b = Math.max(b, e);
    }
    total += b - a;
  }
  return r1(total / HOUR);
}

/* ---------- זמן וכסף ---------- */

/** מהאפיון שהושלם עד המסירה או אישור הסרטון הסופי (המוקדם מביניהם). בסטודיו: החציון של מה שהסתיים בטווח */
function leadHours(s: Scope, d: Data, delivered: Array<{ id: string; at: string }>): number | null {
  const end = new Map<string, string>();
  const earlier = (project: string | null, at: string | null | undefined) => {
    if (!project || !at) return;
    const cur = end.get(project);
    if (!cur || at < cur) end.set(project, at);
  };
  for (const p of delivered) earlier(p.id, p.at);
  for (const g of rows<{ project_id: string; at: string }>(s, 'SELECT project_id, approved_at AS at FROM stage_gates', { where: "stage = 'editing' AND approved_at IS NOT NULL" }))
    earlier(g.project_id, g.at);
  for (const e of d.events) if (e.type === 'media.approved' && d.takeById.get(String(payloadOf(e).mediaId))?.kind === 'final') earlier(e.project_id, e.created_at);
  const hours: number[] = [];
  for (const [project, at] of end) {
    const start = d.briefDone.get(project);
    if (!start || at <= start || at < s.from) continue;
    hours.push((Date.parse(at) - Date.parse(start)) / HOUR);
  }
  const v = s.pid ? (hours[0] ?? null) : median(hours);
  return v === null ? null : r1(v);
}

/** שעות עבודה מתועדות (טיימר ורישום ידני); טיימר שרץ — עד עכשיו */
function workHours(s: Scope): number {
  const list = rows<{ started_at: string; ended_at: string | null }>(s, 'SELECT started_at, ended_at FROM time_entries', s.from ? { where: `started_at >= '${s.from}'` } : {});
  const ms = list.reduce((a, e) => a + Math.max(0, Math.min(e.ended_at ? Date.parse(e.ended_at) : s.nowMs, s.nowMs) - Date.parse(e.started_at)), 0);
  return r1(ms / HOUR);
}

/**
 * קרדיטים שיצאו: מיומן ההרצות (מה שנשלח לפי העלות שדווחה, אחרת ההערכה; מה שלא ידוע אם נשלח — לפי ההערכה),
 * והרצות ישנות בלי יומן — לפי מה שדווח. הסנכרון מהמחשב של אוהד כבר כולל כל מה שיצא בחשבון, גם את ההרצות האלה,
 * ולכן לכל פרויקט לוקחים את הגבוה מבין השניים, לא סכום.
 */
function credits(s: Scope): number {
  const after = s.from ? ` AND at >= '${s.from}'` : '';
  const machine = new Map<string, number>();
  const add = (p: string, n: number | null) => machine.set(p, (machine.get(p) ?? 0) + (Number(n) || 0));
  const items = rows<{ project_id: string; status: string; credits: number | null; est: number }>(
    s,
    'SELECT project_id, status, credits, est FROM (SELECT project_id, status, credits, est_credits AS est, COALESCE(submitted_at, updated_at) AS at FROM hf_run_items)',
    { where: `status IN ('submitted', 'done', 'unknown', 'failed')${after}` },
  );
  for (const i of items) add(i.project_id, i.status === 'failed' ? i.credits : (i.credits ?? i.est));
  const legacy = rows<{ project_id: string; credits: number }>(s, 'SELECT project_id, credits FROM (SELECT project_id, credits, requested_at AS at, id AS rid FROM hf_runs)', {
    where: `NOT EXISTS (SELECT 1 FROM hf_run_items i WHERE i.run_id = rid)${after}`,
  });
  for (const r of legacy) add(r.project_id, r.credits);
  // בסטודיו: הסנכרון מצטבר לכל הפרויקט, ולכן נספר רק לפרויקטים שעבדו עליהם בטווח
  const active = s.from
    ? new Set((s.ctx.db.prepare('SELECT DISTINCT project_id AS id FROM events WHERE created_at >= ? AND project_id IS NOT NULL').all(s.from) as Array<{ id: string }>).map((r) => r.id))
    : null;
  const synced = new Map<string, number>();
  for (const u of rows<{ project_id: string; hf: number }>(s, 'SELECT project_id, hf_credits AS hf FROM project_usage')) if (!active || active.has(u.project_id)) synced.set(u.project_id, Number(u.hf) || 0);
  let total = 0;
  for (const p of new Set([...machine.keys(), ...synced.keys()])) total += Math.max(machine.get(p) ?? 0, synced.get(p) ?? 0);
  return total;
}

/* ---------- איכות ---------- */

/** הערה שנשלחה עם הבקשה לטייק נרשמת כמעט באותו רגע שהטייק נוצר */
const WITH_TAKE_MS = 5_000;

/**
 * כמה תוצרים אושרו בלי שאדם (אוהד, סשן או הלקוח) ביקש לתקן אותם קודם או תיקן ביד. תיקון שהטייס או בדיקת האיכות עשו לבד
 * לא פוסל — זה בדיוק מה שהטייס אמור לעשות. וריאציות שנוצרו יחד ובחירה ביניהן הן לא תיקון.
 */
function firstPass(s: Scope, d: Data, n: Notes, acts: Action[]): AutonomyMetrics['firstPass'] {
  const res = new Map<Area, { total: number; firstPass: number }>((Object.keys(AREA_LABELS) as Area[]).map((a) => [a, { total: 0, firstPass: 0 }]));
  const count = (area: Area, at: string, clean: boolean) => {
    if (at < s.from) return;
    const r = res.get(area)!;
    r.total++;
    if (clean) r.firstPass++;
  };
  const notesOf = new Map<string, Note[]>();
  for (const x of n.list) if (x.project && x.area) push(notesOf, `${x.project}|${x.area}`, x);
  const noteBefore = (project: string, area: Area, at: string) => (notesOf.get(`${project}|${area}`) ?? []).some((x) => x.at <= at);
  const editBefore = (project: string, kind: ActionKind, at: string) => acts.some((a) => a.project === project && a.kind === kind && a.at < at);

  // תסריט: האישור הראשון בפרויקט, בלי הערה ובלי כתיבה ידנית לפניו
  const scripts = rows<{ project_id: string; at: string }>(s, 'SELECT project_id, MIN(created_at) AS at FROM approvals', {
    where: "subject_type = 'script_version' AND decision = 'approved' GROUP BY project_id",
  });
  for (const a of scripts) count('script', a.at, !noteBefore(a.project_id, 'script', a.at) && !editBefore(a.project_id, 'script', a.at));

  // סטורי בורד: כל שוט מאושר בלוח מאושר, בלי בקשת תיקון ובלי עריכה ידנית של התוכן שלו לפני האישור
  const edited = new Map<string, string[]>();
  for (const e of d.events) if (e.type === 'shot.updated' && s.isOwner(e.actor) && shotEdit(payloadOf(e)) === 'content') push(edited, String(payloadOf(e).shotId), e.created_at);
  const shots = rows<{ id: string; at: string }>(
    s,
    `SELECT id, at FROM (SELECT sh.id AS id, sh.project_id AS project_id,
       COALESCE((SELECT MIN(a.created_at) FROM approvals a WHERE a.subject_type = 'shot' AND a.subject_id = sh.id AND a.decision = 'approved'), b.approved_at, sh.updated_at) AS at
       FROM shots sh JOIN storyboards b ON b.id = sh.storyboard_id WHERE b.status = 'approved' AND sh.approval = 'approved')`,
  );
  for (const sh of shots) count('storyboard', sh.at, !(n.asks.get(sh.id) ?? []).some((t) => t < sh.at) && !(edited.get(sh.id) ?? []).some((t) => t < sh.at));

  // תמונות והנפשה: לכל שוט, אף טייק קודם של אותו סוג לא הוחלף בגלל הערה של אדם
  const byShot = new Map<string, Data['takes']>();
  for (const m of d.takes) if (m.shot_id && (m.kind === 'frame' || m.kind === 'clip')) push(byShot, `${m.shot_id}|${m.kind}`, m);
  for (const m of d.takes) {
    if (m.status !== 'approved') continue;
    if (m.shot_id && (m.kind === 'frame' || m.kind === 'clip')) {
      const before = (byShot.get(`${m.shot_id}|${m.kind}`) ?? []).filter((t) => t.id !== m.id && t.created_at <= m.created_at);
      count(m.kind === 'frame' ? 'image' : 'motion', m.updated_at, !before.some((t) => n.redos.get(t.id)?.includes('correction')));
    } else if (m.kind === 'voiceover' || m.kind === 'final') {
      const area: Area = m.kind === 'voiceover' ? 'voice' : 'edit';
      count(area, m.updated_at, !noteBefore(m.project_id, area, new Date(Date.parse(m.created_at) + WITH_TAKE_MS).toISOString()));
    }
  }
  return [...res.entries()].map(([area, v]) => ({ area, label: AREA_LABELS[area], ...v }));
}

/** ממוצע הנושאים (תסריט, קריינות, סטורי בורד…) של הדוח האחרון לכל פריט. 0–100; null = אין דוח עם ציון */
function qualityScore(s: Scope): number | null {
  const latest = new Map<string, { subject: string; score: number | null }>();
  const list = rows<{ project_id: string; subject: string; subject_id: string; score: number | null }>(s, 'SELECT project_id, subject, subject_id, score FROM quality_reports', {
    where: s.from ? `created_at >= '${s.from}'` : undefined,
    order: 'created_at, rowid',
  });
  for (const r of list) latest.set(`${r.project_id}|${r.subject}|${r.subject_id}`, { subject: r.subject, score: r.score });
  const bySubject = new Map<string, number[]>();
  for (const r of latest.values()) if (typeof r.score === 'number' && Number.isFinite(r.score)) push(bySubject, r.subject, Math.max(0, Math.min(100, r.score)));
  if (!bySubject.size) return null;
  const avgs = [...bySubject.values()].map((v) => v.reduce((a, b) => a + b, 0) / v.length);
  return Math.round(avgs.reduce((a, b) => a + b, 0) / avgs.length);
}

/** הערות של אדם שה-DNA מצא שהן חוזרות על כלל קיים — מה שהבדיקות היו צריכות לתפוס. כל הערה פעם אחת, גם אם תאמה שני כללים */
function repeatCorrections(s: Scope): number {
  const r = s.ctx.db
    .prepare(
      `SELECT COUNT(DISTINCT f.id) AS n FROM dna_evidence e JOIN feedback f ON f.id = e.feedback_id
       WHERE f.kind IN ('revision', 'note') AND f.created_at >= ?${s.pid ? ' AND COALESCE(f.project_id, e.project_id) = ?' : ''}`,
    )
    .get(s.from, ...(s.pid ? [s.pid] : [])) as { n: number };
  return Number(r.n) || 0;
}

/* ---------- הטייס ---------- */

/** null = הטייס לא רץ בטווח */
function autopilotStats(s: Scope, d: Data): AutonomyMetrics['autopilot'] {
  const runs = rows<{ id: string }>(s, 'SELECT id FROM autopilot_runs', s.from ? { where: `started_at >= '${s.from}'` } : {});
  if (!runs.length) return null;
  const ids = new Set(runs.map((r) => r.id));
  // המתנה שנרשמת שוב בכל סיבוב היא המתנה אחת, עד שמשהו אחר נרשם בהרצה
  const log = rows<{ run_id: string; kind: string; message: string }>(s, 'SELECT l.run_id AS run_id, l.kind AS kind, l.message AS message FROM autopilot_log l JOIN autopilot_runs r ON r.id = l.run_id', {
    col: 'r.project_id',
    order: 'l.run_id, l.at, l.rowid',
  });
  let waits = 0;
  let prev = '';
  for (const l of log) {
    if (!ids.has(l.run_id)) continue;
    const key = `${l.run_id}|${l.kind}|${l.message}`;
    if (l.kind === 'wait' && key !== prev) waits++;
    prev = key;
  }
  const questions = new Set(d.decisions.filter((x) => ids.has(x.run_id)).map((x) => `${x.run_id}|${x.key}`));
  return { runs: runs.length, waits, ownerQuestions: questions.size };
}

const LAST = 20;
const AUTOMATE_AT = 0.9;

/**
 * מצב צל לכל תחנה: כמה פעמים אוהד (או סשן בשמו) בחר במה שהמערכת המליצה. "עבר הזמן" לא נספר — אף אחד לא בחר.
 * total = החלטות שהייתה בהן המלצה להשוות אליה. אוטומציה רק אחרי 20 החלטות לפחות, 90% הסכמה ב-20 האחרונות ובלי טעות קריטית בהן.
 * כל ההיסטוריה (לא רק הטווח): ה-20 האחרונות הן מה שקובע.
 */
function gates(d: Data): GateAgreement[] {
  const last = new Map<string, DecisionRow>();
  for (const x of d.decisions) if (answered(x)) last.set(`${x.run_id}|${x.key}`, x);
  const byGate = new Map<string, DecisionRow[]>();
  for (const x of last.values()) push(byGate, x.gate, x);
  return [...byGate.entries()]
    .map(([gate, all]) => {
      const list = all.filter((x) => agreedWith(x) !== null).sort((a, b) => (a.answered_at! < b.answered_at! ? -1 : 1));
      const tail = list.slice(-LAST);
      const share = list.length >= LAST ? tail.filter((x) => agreedWith(x)).length / LAST : null;
      const g = gate.split(':')[0];
      return {
        gate,
        label: (AUTOPILOT_STOPS as Record<string, string>)[g] ?? (AUTOPILOT_STEP_LABELS as Record<string, string>)[g] ?? gate,
        total: list.length,
        agreed: list.filter((x) => agreedWith(x)).length,
        critical: all.filter((x) => x.critical).length,
        last20: share === null ? null : r2(share),
        canAutomate: share !== null && share >= AUTOMATE_AT && !tail.some((x) => x.critical),
      };
    })
    .sort((a, b) => b.total - a.total || a.gate.localeCompare(b.gate));
}

/* ---------- מגמה ---------- */

function trend(s: Scope, acts: Action[], human: Note[], stops: Stop[], delivered: Array<{ at: string }>): AutonomyMetrics['trend'] {
  const weeks = lastWeeks(s.nowMs, 12).map((w) => ({ ...w, interventions: 0, corrections: 0, stops: 0, delivered: 0 }));
  const put = (at: string, key: 'interventions' | 'corrections' | 'stops' | 'delivered') => {
    const w = weeks.find((x) => at >= x.from && at < x.to);
    if (w) w[key]++;
  };
  for (const a of acts) put(a.at, 'interventions');
  for (const x of human) put(x.at, 'corrections');
  for (const x of stops) put(x.at, 'stops');
  for (const p of delivered) put(p.at, 'delivered');
  return weeks.map((w) => ({ week: w.week, interventions: w.interventions, corrections: w.corrections, stops: w.stops, delivered: w.delivered }));
}
