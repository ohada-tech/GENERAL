/**
 * היסטוריית התיקונים של שוט אחד, ומה רץ עליו עכשיו ברקע.
 * נבנית ממה שכבר נשמר במערכת: הערות תיקון (events), התיקון של Claude, הרצות בהיגספילד (agent_tasks / hf_runs)
 * והטייקים שנוצרו. בלי טבלה חדשה — כך גם התיקונים הישנים מופיעים.
 */
import type { Ctx } from '../context.js';
import { NotFoundError } from '../context.js';
import { getShot } from '../db/repo.js';
import { getTask } from './agent-tasks.js';

export type ShotHistoryKind = 'note' | 'revised' | 'redo' | 'run' | 'take';
export type ShotHistoryState = 'queued' | 'running' | 'done' | 'partial' | 'failed' | 'blocked' | 'cancelled';

export interface ShotHistoryItem {
  at: string;
  kind: ShotHistoryKind;
  text: string;
  /** להרצות: מה המצב שלה */
  state?: ShotHistoryState;
  /** לטייקים: הגרסה */
  version?: number;
}

export interface ShotHistory {
  shotId: string;
  /** מה רץ עכשיו על השוט ברקע (ריק = כלום) */
  running: Array<{ text: string; state: 'queued' | 'running'; since: string }>;
  /** מהחדש לישן */
  items: ShotHistoryItem[];
  /**
   * התיקון האחרון על השוט לא רץ (נעצר / נכשל) ואין אחריו טייק חדש ולא משהו שרץ עכשיו —
   * מוצג בכרטיס בבולט עם הסיבה ו"הרץ שוב", כדי שתיקון לא ייראה כאילו "לא זז" בלי הסבר.
   * taskId: הרצת Claude באנלימיטד שאפשר לשלוח שוב (POST /api/agent/:tid/retry).
   */
  /** jobId: התיקון של Claude לתיאור ולפרומפט נכשל (POST /api/jobs/:jid/retry). */
  stuck: { at: string; reason: string; taskId: string | null; jobId?: string | null } | null;
}

/** הסיבה שהרצה נעצרה, בשורה אחת קריאה: מה ש-Claude דיווח (blockedBy) או הפסקה הראשונה של התשובה שלו */
export function stopReason(blocked: Array<{ detail: string }>, result: string): string {
  const fromBlock = blocked.map((b) => b.detail.trim()).find(Boolean);
  const raw = fromBlock || String(result ?? '').trim();
  const first = raw
    .replace(/RESULT_JSON[\s\S]*$/, '')
    .split(/\n\s*\n/)[0]
    .replace(/[*`_#>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return clip(first || 'ההרצה נעצרה בלי הסבר', 240);
}

const KIND_HE: Record<string, string> = { frame: 'תמונה', clip: 'הנפשה', lipsync: 'ליפסינק' };
const parse = (s: string | null | undefined): Record<string, unknown> => {
  try {
    const v = JSON.parse(s ?? '{}');
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};
const hasShot = (ids: string | null | undefined, shotId: string) => {
  try {
    const v = JSON.parse(ids ?? '[]');
    return Array.isArray(v) && v.map(String).includes(shotId);
  } catch {
    return false;
  }
};
const clip = (s: string, n = 400) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function shotHistory(ctx: Ctx, shotId: string): ShotHistory {
  const shot = getShot(ctx.db, shotId);
  if (!shot) throw new NotFoundError('שוט');
  const pid = shot.projectId;
  const items: ShotHistoryItem[] = [];
  const running: ShotHistory['running'] = [];
  // ההרצה האחרונה על השוט (אנלימיטד או קרדיטים) — לזיהוי תיקון שנתקע
  type RunInfo = { at: string; end: string; state: ShotHistoryState; reason: string; taskId: string | null; jobId?: string | null };
  const runs0: { last: RunInfo | null } = { last: null };
  const noteRun = (r: RunInfo) => {
    if (!runs0.last || r.at >= runs0.last.at) runs0.last = r;
  };

  // הערות ותיקונים: הערה על השוט, Claude תיקן את השוט, בקשת גרסה חדשה לטייק
  const mediaShot = new Map<string, { shot: string | null; kind: string }>();
  const shotOfMedia = (id: string) => {
    if (!mediaShot.has(id)) {
      const r = ctx.db.prepare('SELECT shot_id, kind FROM media WHERE id = ?').get(id) as { shot_id: string | null; kind: string } | undefined;
      mediaShot.set(id, { shot: r?.shot_id ?? null, kind: r?.kind ?? '' });
    }
    return mediaShot.get(id)!;
  };
  const events = ctx.db
    .prepare(
      `SELECT type, message, payload, created_at FROM events WHERE project_id = ?
         AND type IN ('shot.create_requested','shot.created','shot.revision_requested','shot.revised','media.redo_requested','media.regenerate') ORDER BY created_at`,
    )
    .all(pid) as Array<{ type: string; message: string; payload: string; created_at: string }>;
  for (const e of events) {
    const p = parse(e.payload);
    if (e.type === 'shot.create_requested') {
      if (p.shotId === shotId) items.push({ at: e.created_at, kind: 'note', text: clip(`שוט חדש: ${String(p.note ?? '')}`) });
    } else if (e.type === 'shot.created') {
      if (p.shotId === shotId) items.push({ at: e.created_at, kind: 'revised', text: 'Claude כתב את השוט לפי הבקשה' });
    } else if (e.type === 'shot.revision_requested') {
      if (p.shotId !== shotId) continue;
      const note = e.message.replace(/^שוט \d+ — נדרש תיקון:\s*/, '').trim();
      // הערה שנייה בזמן תיקון מצורפת לקודמת — מציגים רק את החדש
      const prev = items.filter((i) => i.kind === 'note').at(-1)?.text;
      const text = prev && note.startsWith(`${prev}\n`) ? note.slice(prev.length + 1) : note;
      items.push({ at: e.created_at, kind: 'note', text: clip(text) });
    } else if (e.type === 'shot.revised') {
      if (p.shotId !== shotId) continue;
      const changed = Array.isArray(p.changed) ? (p.changed as unknown[]).map(String).filter(Boolean) : [];
      items.push({ at: e.created_at, kind: 'revised', text: changed.length ? `Claude עדכן: ${changed.join(' · ')}` : 'Claude עבר על ההערה — לא היה מה לשנות בפרומפט' });
    } else {
      const mid = String(p.mediaId ?? '');
      const sid = typeof p.shotId === 'string' ? p.shotId : mid ? shotOfMedia(mid).shot : null;
      if (sid !== shotId) continue;
      const kind = String(p.kind ?? (mid ? shotOfMedia(mid).kind : ''));
      const feedback = String(p.feedback ?? '').trim() || e.message.replace(/^[^—]*—\s*/, '').trim();
      // יצירה מחדש בלי הערה (למשל אחרי תיקון בסטורי בורד) — הטייק החדש כבר יופיע לבד
      if (!feedback || feedback === e.message) continue;
      items.push({ at: e.created_at, kind: 'redo', text: clip(`${KIND_HE[kind] ?? 'טייק'}: ${feedback}`) });
    }
  }

  // הרצות של Claude בהיגספילד (אנלימיטד) לשוט הזה
  const tasks = ctx.db
    .prepare("SELECT id, shot_ids FROM agent_tasks WHERE project_id = ? AND kind = 'hf_unlimited' AND shot_ids IS NOT NULL ORDER BY requested_at")
    .all(pid) as Array<{ id: string; shot_ids: string | null }>;
  for (const r of tasks) {
    if (!hasShot(r.shot_ids, shotId)) continue;
    const t = getTask(ctx, r.id);
    const what = t.stage === 'animation' ? 'הנפשה' : 'תמונה';
    const state: ShotHistoryState = t.outcome === 'active' ? (t.status === 'running' ? 'running' : 'queued') : t.outcome;
    const reason = state === 'blocked' || state === 'failed' ? stopReason(t.blockedBy, t.result) : '';
    items.push({ at: t.requestedAt, kind: 'run', state, text: `${what} חדשה ב-Higgsfield (Claude, אנלימיטד)${reason ? ` — ${reason}` : ''}` });
    noteRun({ at: t.requestedAt, end: t.finishedAt ?? t.requestedAt, state, reason, taskId: t.id });
    if (state === 'queued' || state === 'running') running.push({ text: `${what} חדשה ב-Higgsfield`, state, since: t.startedAt ?? t.requestedAt });
  }
  // הרצות בקרדיטים (ה-CLI)
  const runs = ctx.db
    .prepare('SELECT stage, status, error, shot_ids, requested_at, started_at FROM hf_runs WHERE project_id = ? AND shot_ids IS NOT NULL ORDER BY requested_at')
    .all(pid) as Array<{ stage: string; status: string; error: string; shot_ids: string | null; requested_at: string; started_at: string | null }>;
  for (const r of runs) {
    if (!hasShot(r.shot_ids, shotId)) continue;
    const what = r.stage === 'animation' ? 'הנפשה' : 'תמונה';
    const state: ShotHistoryState =
      r.status === 'queued' || r.status === 'running' ? (r.status as 'queued' | 'running') : r.status === 'failed' ? 'failed' : r.status === 'cancelled' ? 'cancelled' : 'done';
    items.push({ at: r.requested_at, kind: 'run', state, text: `${what} חדשה ב-Higgsfield (קרדיטים)${state === 'failed' && r.error ? ` — ${clip(r.error, 160)}` : ''}` });
    noteRun({ at: r.requested_at, end: r.requested_at, state, reason: state === 'failed' ? clip(r.error || 'ההרצה נכשלה', 240) : '', taskId: null });
    if (state === 'queued' || state === 'running') running.push({ text: `${what} חדשה ב-Higgsfield (קרדיטים)`, state, since: r.started_at ?? r.requested_at });
  }
  // Claude מתקן את השוט עכשיו (שכתוב הפרומפט לפי ההערה)
  const revising = ctx.db
    .prepare("SELECT status, created_at, started_at FROM jobs WHERE project_id = ? AND type = 'shot.revise' AND status IN ('queued','running') AND json_extract(payload, '$.shotId') = ?")
    .all(pid, shotId) as Array<{ status: string; created_at?: string; started_at: string | null }>;
  for (const j of revising)
    running.push({ text: 'Claude מתקן את השוט לפי ההערה', state: j.status === 'running' ? 'running' : 'queued', since: j.started_at ?? j.created_at ?? '' });
  // התיקון עצמו נכשל (למשל Claude מנותק): בלי זה השוט נראה כאילו לא קרה כלום אחרי ההערה
  const failedFix = ctx.db
    .prepare("SELECT id, last_error, created_at, finished_at FROM jobs WHERE project_id = ? AND type = 'shot.revise' AND status = 'failed' AND json_extract(payload, '$.shotId') = ? ORDER BY created_at DESC LIMIT 1")
    .get(pid, shotId) as { id: string; last_error: string | null; created_at: string; finished_at: string | null } | undefined;
  // רק כשהשוט עוד מחכה לתיקון: שוט שאושר או נערך ידנית מאז לא מקבל דגל
  const fixedAfter = failedFix && (shot.approval !== 'needs_revision' || items.some((i) => i.kind === 'revised' && i.at > failedFix.created_at) || ctx.db
    .prepare("SELECT 1 FROM jobs WHERE project_id = ? AND type = 'shot.revise' AND status <> 'failed' AND json_extract(payload, '$.shotId') = ? AND created_at > ?")
    .get(pid, shotId, failedFix.created_at));
  if (failedFix && !fixedAfter)
    noteRun({ at: failedFix.created_at, end: failedFix.finished_at ?? failedFix.created_at, state: 'failed', reason: stopReason([], failedFix.last_error ?? ''), taskId: null, jobId: failedFix.id });
  // ממתין שההרצה הנוכחית תסתיים ואז יישלח לבד
  if (!running.length && ctx.db.prepare('SELECT 1 FROM shot_image_retry WHERE shot_id = ?').get(shotId))
    running.push({ text: 'תמונה חדשה ממתינה בתור (תישלח כשההרצה הנוכחית תסתיים)', state: 'queued', since: '' });

  // הטייקים שנוצרו
  const takes = ctx.db
    .prepare("SELECT kind, version, status, note, created_at FROM media WHERE shot_id = ? AND kind IN ('frame','clip','lipsync') ORDER BY created_at")
    .all(shotId) as Array<{ kind: string; version: number; status: string; note: string; created_at: string }>;
  for (const m of takes) {
    if (m.status === 'generating') {
      running.push({ text: `${KIND_HE[m.kind] ?? 'טייק'} v${m.version} נוצרת עכשיו`, state: 'running', since: m.created_at });
      continue;
    }
    items.push({
      at: m.created_at,
      kind: 'take',
      version: m.version,
      state: m.status === 'failed' ? 'failed' : undefined,
      text: `${KIND_HE[m.kind] ?? 'טייק'} v${m.version}${m.status === 'failed' ? ' נכשלה' : ' נוצרה'}`,
    });
  }

  items.sort((a, b) => b.at.localeCompare(a.at));
  const last = runs0.last;
  const stuck =
    last && (last.state === 'blocked' || last.state === 'failed') && !running.length && !takes.some((m) => m.status !== 'failed' && m.created_at > last.at)
      ? { at: last.end, reason: last.reason, taskId: last.taskId, ...(last.jobId ? { jobId: last.jobId } : {}) }
      : null;
  return { shotId, running, items: items.slice(0, 80), stuck };
}
