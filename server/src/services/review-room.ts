/**
 * חדר תיקונים בתוך המערכת (כמו החדרים של סופיה וקבע לי תור): נגן של גרסת הסרטון, השוטים של הסטורי בורד,
 * והערות לפי שוט / פריים (זמן בסרטון) / קריינות / טקסט על המסך, או הערה כללית.
 * המערכת מציעה אותו ברגע שגרסה ראשונה של הסרטון מוכנה; ההערות נשלחות בלחיצה לסבב התיקונים.
 */
import type { Ctx } from '../context.js';
import { GateError, NotFoundError } from '../context.js';
import { uid } from '../db/db.js';
import { currentStoryboard, getProject, listMedia, listShots } from '../db/repo.js';
import { emit } from '../workflow/events.js';
import { CUT_FPS, sentCut } from './cut-room.js';
import { addRevisionItems, listRevisions, openRevision } from './revisions.js';

export const REVIEW_KINDS = ['general', 'shot', 'frame', 'vo', 'text'] as const;
export type ReviewKind = (typeof REVIEW_KINDS)[number];
const KIND_HE: Record<ReviewKind, string> = { general: 'כללי', shot: 'שוט', frame: 'פריים', vo: 'קריינות', text: 'טקסט על המסך' };

export interface ReviewNote {
  id: string;
  mediaId: string | null;
  shotId: string | null;
  shotNumber: number | null;
  kind: ReviewKind;
  atSec: number | null;
  text: string;
  done: boolean;
  /** שם הלקוח, כשההערה נכתבה בעמוד הלקוח */
  author: string;
  /** נשלחה לסבב תיקונים */
  revisionId: string | null;
  createdAt: string;
}

type Row = {
  id: string;
  media_id: string | null;
  shot_id: string | null;
  shot_number: number | null;
  kind: ReviewKind;
  at_sec: number | null;
  text: string;
  done: number;
  author: string;
  revision_id: string | null;
  created_at: string;
};
const map = (r: Row): ReviewNote => ({
  id: r.id,
  mediaId: r.media_id,
  shotId: r.shot_id,
  shotNumber: r.shot_number,
  kind: r.kind,
  atSec: r.at_sec,
  text: r.text,
  done: !!r.done,
  author: r.author ?? '',
  revisionId: r.revision_id,
  createdAt: r.created_at,
});

export function listReviewNotes(ctx: Ctx, projectId: string): ReviewNote[] {
  return (ctx.db.prepare('SELECT * FROM review_notes WHERE project_id = ? ORDER BY created_at, rowid').all(projectId) as Row[]).map(map);
}

/** גרסאות הסרטון (תוצרי עריכה מוכנים), מהחדשה לישנה */
function cuts(ctx: Ctx, projectId: string) {
  return listMedia(ctx.db, projectId, 'final').filter((m) => (m.status === 'ready' || m.status === 'approved') && m.assetId);
}

/**
 * להציע חדר תיקונים: יש גרסה מוכנה של הסרטון (במערכת, או שנמסרה / נפתח סבב תיקונים מחוץ למערכת),
 * עוד לא נכתבה בו אף הערה, ואוהד לא אמר "לא צריך".
 */
export function reviewOffer(ctx: Ctx, projectId: string): boolean {
  const p = getProject(ctx.db, projectId);
  if (!p || p.settings.reviewRoom === 'dismissed') return false;
  if (ctx.db.prepare('SELECT 1 FROM review_notes WHERE project_id = ? LIMIT 1').get(projectId)) return false;
  return cuts(ctx, projectId).length > 0 || !!p.deliveredAt || listRevisions(ctx, projectId).length > 0;
}

const fmtSec = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

export function reviewRoom(ctx: Ctx, projectId: string) {
  const p = getProject(ctx.db, projectId);
  if (!p) throw new NotFoundError('פרויקט');
  const sb = currentStoryboard(ctx.db, projectId);
  const shots = sb ? listShots(ctx.db, sb.id) : [];
  // תמונה לכל שוט: הטייק האחרון שנוצר בהפקה, ואם אין — תמונת הסטורי בורד
  const frames = new Map<string, string>();
  for (const m of listMedia(ctx.db, projectId, 'frame')) {
    if (m.shotId && !frames.has(m.shotId) && m.assetId && (m.status === 'ready' || m.status === 'approved')) frames.set(m.shotId, m.id);
  }
  let t = 0;
  const cut = sentCut(ctx, projectId);
  const shotList = shots.map((s) => {
    const startSec = t;
    // אורכים שנקבעו בחדר העריכה: זה האורך של השוט בסרט
    const durationSec = cut?.[s.id] ? cut[s.id]! / CUT_FPS : s.durationSec;
    t += durationSec || 0;
    return {
      id: s.id,
      number: s.number,
      narration: s.narration,
      action: s.action,
      durationSec,
      startSec,
      frameMediaId: frames.get(s.id) ?? null,
      previewAssetId: s.previewAssetId,
    };
  });
  return {
    offer: reviewOffer(ctx, projectId),
    versions: cuts(ctx, projectId).map((m, i, all) => ({
      id: m.id,
      number: all.length - i,
      createdAt: m.createdAt,
      durationSec: m.durationSec,
      status: m.status,
      note: m.note,
    })),
    shots: shotList,
    notes: listReviewNotes(ctx, projectId),
    approvals: listReviewApprovals(ctx, projectId),
    openRevision: listRevisions(ctx, projectId).find((r) => !r.closedAt)?.number ?? null,
  };
}

export interface ReviewApproval {
  shotId: string;
  /** הגרסה של הסרטון שבה השוט אושר (null = בלי גרסה) */
  mediaId: string | null;
  approvedAt: string;
}

export function listReviewApprovals(ctx: Ctx, projectId: string): ReviewApproval[] {
  return (
    ctx.db.prepare('SELECT shot_id, media_id, approved_at FROM review_approvals WHERE project_id = ? ORDER BY approved_at').all(projectId) as Array<{
      shot_id: string;
      media_id: string;
      approved_at: string;
    }>
  ).map((r) => ({ shotId: r.shot_id, mediaId: r.media_id || null, approvedAt: r.approved_at }));
}

/** אישור / ביטול אישור של שוט בגרסה של הסרטון, מתוך חדר התיקונים */
export function setReviewApproval(ctx: Ctx, projectId: string, input: { shotId?: string; mediaId?: string | null; approved?: boolean }) {
  const p = getProject(ctx.db, projectId);
  if (!p) throw new NotFoundError('פרויקט');
  const s = ctx.db.prepare('SELECT id, number FROM shots WHERE id = ? AND project_id = ?').get(String(input.shotId ?? ''), projectId) as
    | { id: string; number: number }
    | undefined;
  if (!s) throw new NotFoundError('שוט');
  const mediaId = input.mediaId ? String(input.mediaId) : '';
  if (mediaId && !ctx.db.prepare('SELECT 1 FROM media WHERE id = ? AND project_id = ?').get(mediaId, projectId)) throw new NotFoundError('גרסה');
  if (input.approved === false) {
    ctx.db.prepare('DELETE FROM review_approvals WHERE project_id = ? AND media_id = ? AND shot_id = ?').run(projectId, mediaId, s.id);
  } else {
    ctx.db
      .prepare('INSERT OR REPLACE INTO review_approvals (project_id, media_id, shot_id, approved_at) VALUES (?, ?, ?, ?)')
      .run(projectId, mediaId, s.id, ctx.now().toISOString());
  }
  return listReviewApprovals(ctx, projectId);
}

export function addReviewNote(
  ctx: Ctx,
  projectId: string,
  input: { mediaId?: string | null; shotId?: string | null; kind?: string; atSec?: number | null; text?: string },
) {
  const p = getProject(ctx.db, projectId);
  if (!p) throw new NotFoundError('פרויקט');
  const text = String(input.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 600);
  if (!text) throw new GateError('כתוב את ההערה', 400);
  const kind: ReviewKind = REVIEW_KINDS.find((k) => k === input.kind) ?? (input.shotId ? 'shot' : 'general');
  let shotNumber: number | null = null;
  let shotId: string | null = null;
  if (input.shotId) {
    const s = ctx.db.prepare('SELECT id, number FROM shots WHERE id = ? AND project_id = ?').get(input.shotId, projectId) as { id: string; number: number } | undefined;
    if (!s) throw new NotFoundError('שוט');
    shotId = s.id;
    shotNumber = s.number;
  }
  const atSec = typeof input.atSec === 'number' && Number.isFinite(input.atSec) && input.atSec >= 0 ? Math.round(input.atSec * 10) / 10 : null;
  const id = uid();
  ctx.db
    .prepare('INSERT INTO review_notes (id, project_id, media_id, shot_id, shot_number, kind, at_sec, text, done, revision_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)')
    .run(id, projectId, input.mediaId ?? null, shotId, shotNumber, kind, atSec, text, ctx.now().toISOString());
  return map(ctx.db.prepare('SELECT * FROM review_notes WHERE id = ?').get(id) as Row);
}

export function updateReviewNote(ctx: Ctx, noteId: string, input: { done?: boolean; text?: string }) {
  const r = ctx.db.prepare('SELECT * FROM review_notes WHERE id = ?').get(noteId) as Row | undefined;
  if (!r) throw new NotFoundError('הערה');
  const text = input.text !== undefined ? String(input.text).replace(/\s+/g, ' ').trim().slice(0, 600) || r.text : r.text;
  const done = input.done !== undefined ? (input.done ? 1 : 0) : r.done;
  ctx.db.prepare('UPDATE review_notes SET text = ?, done = ? WHERE id = ?').run(text, done, noteId);
  return map(ctx.db.prepare('SELECT * FROM review_notes WHERE id = ?').get(noteId) as Row);
}

/** הערה שעוד לא נשלחה לסבב — אפשר למחוק (נכתבה בטעות) */
export function deleteReviewNote(ctx: Ctx, noteId: string) {
  const r = ctx.db.prepare('SELECT * FROM review_notes WHERE id = ?').get(noteId) as Row | undefined;
  if (!r) throw new NotFoundError('הערה');
  if (r.revision_id) throw new GateError('ההערה כבר נשלחה לסבב התיקונים', 409);
  ctx.db.prepare('DELETE FROM review_notes WHERE id = ?').run(noteId);
  return { ok: true };
}

/** שורה אחת לסבב התיקונים: "שוט 3 · 0:07 · קריינות: …" */
export function noteLine(n: Pick<ReviewNote, 'kind' | 'shotNumber' | 'atSec' | 'text'>) {
  const parts: string[] = [];
  if (n.shotNumber != null) parts.push(`שוט ${n.shotNumber}`);
  if (n.atSec != null) parts.push(fmtSec(n.atSec));
  const head = parts.join(' · ');
  const kind = n.kind === 'shot' || (n.kind === 'general' && head) ? '' : KIND_HE[n.kind];
  const label = [head, kind].filter(Boolean).join(' · ');
  return label ? `${label}: ${n.text}` : n.text;
}

/** כל ההערות שעוד לא נשלחו → סבב התיקונים הפתוח, או סבב חדש */
export function sendReviewToRevision(ctx: Ctx, projectId: string) {
  const pending = listReviewNotes(ctx, projectId).filter((n) => !n.revisionId && !n.done);
  if (!pending.length) throw new GateError('אין הערות חדשות לשליחה', 409);
  const lines = pending.map(noteLine).join('\n');
  const open = listRevisions(ctx, projectId).find((r) => !r.closedAt);
  const round = open ? addRevisionItems(ctx, open.id, lines) : openRevision(ctx, projectId, { notes: lines, source: 'חדר תיקונים' });
  const mark = ctx.db.prepare('UPDATE review_notes SET revision_id = ? WHERE id = ?');
  for (const n of pending) mark.run(round.id, n.id);
  if (open)
    emit(ctx, { projectId, type: 'project.progress', actor: 'אוהד', message: `🎬 חדר תיקונים: ${pending.length} הערות נוספו לסבב תיקונים ${round.number}`, payload: { revision: round.number, items: pending.length } });
  return { round, sent: pending.length };
}
