/**
 * הערות תיקון — של הבעלים, של סשן או של הלקוח — כל הערה פעם אחת גם כשנשמרה בכמה מקומות (אישור, אירוע, למידה, סבב),
 * והתיקונים שהמערכת עשתה מעצמה: הטייס, או בדיקת האיכות.
 */
import { AUTOPILOT_ACTOR } from '../context.js';
import { answered, asList, hasNote, norm, payloadOf, qaNotes, rows, type Data, type Ev, type Scope, type Take, type Who } from './metrics-data.js';
import { noteLine, type ReviewKind } from './review-room.js';

/** התחום שההערה מתקנת; null = לא ידוע (סבב לקוח כללי, תשובה לשאלה בלי תחנה) */
export type Area = 'script' | 'storyboard' | 'image' | 'motion' | 'voice' | 'edit';
export const AREA_LABELS: Record<Area, string> = { script: 'תסריט', storyboard: 'סטורי בורד', image: 'תמונות', motion: 'הנפשה', voice: 'קריינות', edit: 'עריכה' };
const KIND_AREA: Record<string, Area> = { frame: 'image', clip: 'motion', voiceover: 'voice', music: 'edit', final: 'edit' };
const LESSON_AREA: Record<string, Area> = { script: 'script', storyboard: 'storyboard', image: 'image', motion: 'motion', audio: 'voice', editing: 'edit' };
/** תחנת הטייס ← תחום */
export function gateArea(gate: string): Area | null {
  const g = gate.split(':')[0];
  if (g === 'concept' || g === 'script') return 'script';
  if (g === 'voice' || g === 'storyboard' || g === 'motion') return g;
  if (g === 'images' || g === 'look') return 'image';
  if (g === 'animation') return 'motion';
  return g === 'edit' || g === 'final' || g === 'review' || g === 'qa' || g === 'sound' ? 'edit' : null;
}

export interface Note {
  at: string;
  project: string | null;
  who: Who | 'client';
  area: Area | null;
}

/** correction = אדם ביקש · qa = לפי בדיקת האיכות · follow = המשך של תיקון שכבר נספר · auto = הטייס מעצמו */
export type RedoClass = 'correction' | 'qa' | 'follow' | 'auto';

export interface Notes {
  /** כל ההערות לפי סדר הזמן, גם לפני הטווח */
  list: Note[];
  /** בטווח בלבד */
  selfFixes: number;
  /** בקשות לגרסה חדשה, לפי הטייק שהוחלף */
  redos: Map<string, RedoClass[]>;
  /** מתי אדם ביקש לתקן שוט */
  asks: Map<string, string[]>;
}

/** טקסטים קבועים שהמערכת כותבת כשאין הערה של אדם */
const QA_DEFAULT = norm('תיקון לפי בדיקת האיכות');
export const FOLLOW_NOTES = new Set(['השוט תוקן', 'השוט שונה בעריכת הסטורי בורד — צריך גרסה חדשה', 'התמונה של השוט תוקנה — צריך קליפ חדש'].map(norm));
const CLIENT_PREFIX = 'הלקוח:';
export const REVIEW_ROOM = 'חדר תיקונים';

const push = <K, V>(m: Map<K, V[]>, k: K, v: V) => {
  const list = m.get(k);
  if (list) list.push(v);
  else m.set(k, [v]);
};
/** "יצירה מחדש: תמונה v2 — ההערה" */
const noteInMessage = (m: string) => (m.includes(' — ') ? m.slice(m.indexOf(' — ') + 3) : '');

interface ApprovalRow {
  project_id: string;
  subject_type: string;
  subject_id: string;
  kind: string;
  decision: string;
  by: string;
  note: string;
  created_at: string;
}

export function collectNotes(s: Scope, d: Data): Notes {
  const list: Note[] = [];
  const redos: Notes['redos'] = new Map();
  const asks: Notes['asks'] = new Map();
  const seen = new Set<string>();
  const once = (key: string) => !seen.has(key) && !!seen.add(key);
  // הטקסטים שכבר יש להם מקור: השורה שלהם בלמידה היא עותק
  const known = new Set<string>();
  const know = (project: string | null, text: unknown) => {
    if (norm(text)) known.add(`${project}|${norm(text)}`);
  };
  const human = (project: string | null, at: string, area: Area | null) => list.push({ at, project, who: d.who(project, at), area });

  /* ---------- תיקונים עצמיים ---------- */
  const fixes = new Map<string | null, number[]>();
  let selfFixes = 0;
  const selfFix = (project: string | null, at: string, apartMs = -1) => {
    const t = Date.parse(at);
    if (fixes.get(project)?.some((x) => Math.abs(x - t) <= apartMs)) return;
    push(fixes, project, t);
    if (at >= s.from) selfFixes++;
  };
  /** פעולה של הטייס: תיקון עצמי, או ביצוע של מה שהבעלים ענה לו */
  const byAutopilot = (project: string | null, at: string): 'auto' | 'correction' => {
    if (d.afterAnswer(project, at)) return 'correction';
    selfFix(project, at);
    return 'auto';
  };

  /* ---------- שוטים: אותה הערה נרשמת שוב בכל שליחה לתיקון, עד שטופלה ---------- */
  const approvals = rows<ApprovalRow>(s, 'SELECT project_id, subject_type, subject_id, kind, decision, by, note, created_at FROM approvals', {
    where: "subject_type IN ('shot', 'script_version')",
    order: 'created_at, rowid',
  });
  type Mark = { at: string; project: string | null; text: string | null; by: string };
  const shotMarks = new Map<string, Mark[]>();
  for (const a of approvals) {
    if (a.subject_type === 'shot') push(shotMarks, a.subject_id, { at: a.created_at, project: a.project_id, text: a.decision === 'changes_requested' ? a.note : null, by: a.by });
  }
  for (const e of d.events) if (e.type === 'shot.revised') push(shotMarks, String(payloadOf(e).shotId), { at: e.created_at, project: e.project_id, text: null, by: e.actor });
  const shotTexts = new Map<string, Array<{ at: string; text: string; used: Set<string> }>>();
  for (const [shot, marks] of shotMarks) {
    let open: string | null = null;
    for (const m of marks.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))) {
      if (m.text === null) {
        open = null;
        continue;
      }
      const text = norm(m.text);
      know(m.project, text);
      push(shotTexts, shot, { at: m.at, text, used: new Set<string>() });
      if (m.by === AUTOPILOT_ACTOR) {
        if (byAutopilot(m.project, m.at) === 'correction') push(asks, shot, m.at);
      } else if (text !== open) {
        // הערה שנוספה לאחת פתוחה נשמרת איתה יחד ("הישנה" + "החדשה") — רק החדשה נספרת
        push(asks, shot, m.at);
        human(m.project, m.at, 'storyboard');
      }
      open = text;
    }
  }

  /* ---------- תסריט ---------- */
  const clientTexts = new Set<string>();
  const client = (project: string, at: string, text: unknown, area: Area | null) => {
    const key = `${project}|${norm(text)}`;
    if (!norm(text) || clientTexts.has(key)) return;
    clientTexts.add(key);
    list.push({ at, project, who: 'client', area });
  };
  for (const a of approvals) {
    if (a.subject_type !== 'script_version' || a.decision !== 'changes_requested') continue;
    know(a.project_id, a.note);
    if (a.kind === 'client') {
      if (once(`client|${a.subject_id}|${norm(a.note)}`)) {
        list.push({ at: a.created_at, project: a.project_id, who: 'client', area: 'script' });
        clientTexts.add(`${a.project_id}|${norm(a.note)}`);
      }
    } else if (a.by !== AUTOPILOT_ACTOR && once(`script|${a.subject_id}|${norm(a.note)}`)) human(a.project_id, a.created_at, 'script');
  }
  for (const j of scriptRevisions(s, d)) {
    know(j.project, j.text);
    if (j.actor === AUTOPILOT_ACTOR) byAutopilot(j.project, j.at);
    else if (s.isOwner(j.actor) && !j.client && once(`script|${j.base}|${norm(j.text)}`)) human(j.project, j.at, 'script');
  }

  /* ---------- תוצרים ---------- */
  for (const e of d.events) {
    if (e.type === 'media.redo_requested' || e.type === 'media.regenerate') {
      const r = redoOf(e, d.takeById);
      const cls: RedoClass =
        e.actor === AUTOPILOT_ACTOR
          ? byAutopilot(e.project_id, e.created_at)
          : !s.isOwner(e.actor)
            ? 'follow'
            : r.text === QA_DEFAULT || (r.take && qaNotes(r.take).includes(r.text))
              ? 'qa'
              : FOLLOW_NOTES.has(r.text) || takesShotNote(r, e.created_at)
                ? 'follow'
                : 'correction';
      push(redos, r.takeId, cls);
      know(e.project_id, r.text);
      if (cls === 'qa') selfFix(e.project_id, e.created_at);
      if (cls === 'correction' && e.actor !== AUTOPILOT_ACTOR && once(`take|${r.takeId}|${r.text}`)) human(e.project_id, e.created_at, KIND_AREA[r.kind] ?? null);
    } else if (e.type === 'voiceover.requested') {
      // בטייק הראשון ההערה היא הכוונה; מהשני היא תיקון
      const p = payloadOf(e);
      const note = d.takeById.get(p.mediaId)?.note ?? '';
      know(e.project_id, note);
      if (norm(note) && Number(p.version) > 1 && s.isOwner(e.actor)) human(e.project_id, e.created_at, 'voice');
    }
  }
  /** הטקסט הוא ההערה שכבר נכתבה על השוט (תמונה חדשה אחרי שהשוט תוקן). כל הערה מסבירה גרסה חדשה אחת מכל סוג */
  function takesShotNote(r: ReturnType<typeof redoOf>, at: string): boolean {
    const src = [...(shotTexts.get(r.shot) ?? [])].reverse().find((x) => x.at <= at && x.text === r.text && !x.used.has(r.kind));
    src?.used.add(r.kind);
    return !!src;
  }

  /* ---------- חדר תיקונים, תשובות לטייס, הלקוח ---------- */
  type ReviewRow = { project_id: string; kind: ReviewKind; shot_number: number | null; at_sec: number | null; text: string; created_at: string };
  for (const n of rows<ReviewRow>(s, 'SELECT project_id, kind, shot_number, at_sec, text, created_at FROM review_notes')) {
    know(n.project_id, n.text);
    know(n.project_id, noteLine({ kind: n.kind, shotNumber: n.shot_number, atSec: n.at_sec, text: n.text }));
    human(n.project_id, n.created_at, n.kind === 'vo' ? 'voice' : 'edit');
  }
  const answers = d.decisions.filter((x) => answered(x) && hasNote(x));
  for (const x of answers) {
    know(x.project_id, x.note);
    if (once(`answer|${x.run_id}|${x.key}|${norm(x.note)}|${x.chips}`)) list.push({ at: x.answered_at!, project: x.project_id, who: x.by_whom as Who, area: gateArea(x.gate) });
  }
  const isKnown = (project: string | null, text: unknown) => known.has(`${project}|${norm(text)}`);
  for (const r of rows<{ project_id: string; items: string; source: string; opened_at: string }>(s, 'SELECT project_id, items, source, opened_at FROM revision_rounds', { order: 'opened_at' })) {
    for (const it of asList(r.items)) {
      // הערה מחדר התיקונים שנוספה לסבב של הלקוח היא של הבעלים, וכבר נספרה
      if (r.source !== REVIEW_ROOM && !isKnown(r.project_id, it.text)) client(r.project_id, r.opened_at, it.text, null);
    }
  }
  const imports = rows<{ project_id: string; items: string; created_at: string }>(s, 'SELECT project_id, items, created_at FROM client_feedback', { order: 'created_at' });
  for (const f of imports) for (const it of asList(f.items)) if (it.include !== false) client(f.project_id, f.created_at, it.text, 'script');

  /* ---------- מה שנשמר רק בלמידה ---------- */
  type FeedbackRow = { project_id: string | null; area: string; kind: string; text: string; created_at: string };
  for (const f of rows<FeedbackRow>(s, 'SELECT project_id, area, kind, text, created_at FROM feedback', { where: "kind IN ('revision', 'note')", order: 'created_at' })) {
    const text = norm(f.text);
    if (text.startsWith(CLIENT_PREFIX)) {
      if (f.project_id) client(f.project_id, f.created_at, text.slice(CLIENT_PREFIX.length), LESSON_AREA[f.area] ?? null);
      continue;
    }
    if (isKnown(f.project_id, text) || clientTexts.has(`${f.project_id}|${text}`)) continue;
    if (answers.some((x) => x.project_id === f.project_id && norm(x.note).length > 5 && text.includes(norm(x.note)) && Math.abs(Date.parse(x.answered_at!) - Date.parse(f.created_at)) < 600_000)) continue;
    // "note" = הערה של הבעלים שסשן העביר ללמידה
    if (f.kind === 'note') list.push({ at: f.created_at, project: f.project_id, who: 'owner', area: LESSON_AREA[f.area] ?? null });
    else human(f.project_id, f.created_at, LESSON_AREA[f.area] ?? null);
  }

  /* ---------- תיקונים עצמיים שאין להם אירוע משלהם ---------- */
  for (const e of rows<{ project_id: string; at: string }>(s, 'SELECT project_id, requested_at AS at FROM edit_runs', { where: 'autopilot_run IS NOT NULL AND round > 1' }))
    if (!d.afterAnswer(e.project_id, e.at)) selfFix(e.project_id, e.at);
  const logged = rows<{ project_id: string; at: string }>(s, 'SELECT r.project_id AS project_id, l.at AS at FROM autopilot_log l JOIN autopilot_runs r ON r.id = l.run_id', { where: "l.kind = 'fix'", col: 'r.project_id', order: 'l.at' });
  for (const l of logged) if (!d.afterAnswer(l.project_id, l.at)) selfFix(l.project_id, l.at, 5_000);
  const written = rows<{ rounds: unknown }>(s, "SELECT CASE WHEN json_valid(content) THEN json_extract(content, '$.qa.rounds') END AS rounds FROM script_versions", {
    where: `source IN ('ai', 'ai_revision') AND created_at >= '${s.from}'`,
  });
  for (const v of written) if (typeof v.rounds === 'number' && v.rounds > 1) selfFixes += Math.round(v.rounds) - 1;

  return { list: list.sort((a, b) => (a.at < b.at ? -1 : 1)), selfFixes, redos, asks };
}

/** איזה טייק ביקשו להחליף, לאיזה שוט ועם איזו הערה */
function redoOf(e: Ev, takes: Map<string, Take>) {
  const p = payloadOf(e);
  const redo = e.type === 'media.redo_requested';
  const takeId = String((redo ? p.mediaId : p.previousId) ?? '');
  const take = takes.get(takeId);
  return { takeId, take, shot: String(p.shotId ?? take?.shot_id ?? ''), kind: String(p.kind ?? take?.kind ?? ''), text: norm(redo ? p.feedback : noteInMessage(e.message)) };
}

/** בקשות כתיבה מחדש של תסריט (תיקון, שיפור, "כתוב מחדש"), עם מי ששלח אותן */
export function scriptRevisions(s: Scope, d: Data) {
  const actors = new Map(d.events.filter((e) => e.type === 'job.queued').map((e) => [String(payloadOf(e).jobId), e.actor]));
  return rows<{ id: string; project_id: string; payload: string; created_at: string }>(s, 'SELECT id, project_id, payload, created_at FROM jobs', { where: "type = 'script.revise'", order: 'created_at, rowid' }).map((j) => {
    const p = payloadOf({ payload: j.payload } as Ev);
    return { project: j.project_id, at: j.created_at, actor: actors.get(j.id) ?? '', base: String(p.baseVersionId ?? ''), text: String(p.feedback ?? ''), client: !!p.feedbackImportId };
  });
}
