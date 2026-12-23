/**
 * פעולות בלחיצה על תוצרים בהיגספילד: תיקון נקודתי, תיקון כל מה שנפסל ב-QA, וריאציות.
 * כל פעולה מסמנת מה לתקן ושולחת את ההרצה בעצמה — לפי המסלול של הפרויקט:
 * קרדיטים → העובד של ה-CLI (hf-runs), אנלימיטד → Claude Code ב-Chrome (agent-tasks).
 */
import type { Ctx } from '../context.js';
import { GateError, NotFoundError } from '../context.js';
import { getMedia, getProject, getShot } from '../db/repo.js';
import { externalRequests, latestMedia, regenerateItem, stalePreviewShots, storyboardEditingAfterApproval } from '../workflow/production.js';
import { emit } from '../workflow/events.js';
import { requestAgentTask } from './agent-tasks.js';
import { autopilotActive } from './autopilot/active.js';
import { requestHfRun } from './hf-runs.js';

type Stage = 'images' | 'animation';
const stageOf = (kind: string): Stage => (kind === 'clip' ? 'animation' : 'images');

function dispatch(ctx: Ctx, projectId: string, stage: Stage, shotIds: string[], variants = 1, note = '') {
  const p = getProject(ctx.db, projectId);
  if (!p) throw new NotFoundError('פרויקט');
  if (p.settings.generator !== 'higgsfield') throw new GateError('הפרויקט לא מוגדר על היגספילד', 409);
  if (p.settings.hfRoute === 'credits') return { route: 'credits' as const, run: requestHfRun(ctx, projectId, stage, 'all', { shotIds, variants }) };
  return { route: 'unlimited' as const, task: requestAgentTask(ctx, projectId, { kind: 'hf_unlimited', stage, scope: 'all', shotIds, variants, note }) };
}

/** "תקן": ההערה נשמרת על הטייק, והשוט רץ מחדש עם התיקון בלבד */
export function fixItem(ctx: Ctx, mediaId: string, feedback: string) {
  const m = getMedia(ctx.db, mediaId);
  if (!m || !m.shotId) throw new NotFoundError('פריט');
  const note = feedback.trim() || ((m.params as { qa?: { note?: string } }).qa?.note ?? '');
  if (!note) throw new GateError('כתוב מה לתקן', 400);
  // פרויקט שלא על היגספילד: יצירה מחדש רגילה (לא מסמנים לתיקון ואז נכשלים בשליחה)
  if (getProject(ctx.db, m.projectId)?.settings.generator !== 'higgsfield') return regenerateItem(ctx, mediaId, note);
  regenerateItem(ctx, mediaId, note);
  return dispatch(ctx, m.projectId, stageOf(m.kind), [m.shotId], 1, note);
}

/** "תקן את כל מה שנפסל ב-QA": כל טייק שהבדיקה פסלה — מחדש, עם הערת הבדיקה */
export function fixQaFailures(ctx: Ctx, projectId: string, stage: Stage) {
  const kind = stage === 'images' ? 'frame' : 'clip';
  const failed = [...latestMedia(ctx, projectId).latest.values()].filter(
    (m) => m.kind === kind && m.shotId && m.status === 'ready' && (m.params as { qa?: { verdict?: string } }).qa?.verdict === 'fail',
  );
  if (!failed.length) throw new GateError('אין טייקים שנפסלו בבדיקת האיכות', 409);
  for (const m of failed) regenerateItem(ctx, m.id, (m.params as { qa?: { note?: string } }).qa?.note ?? 'תיקון לפי בדיקת האיכות');
  return { count: failed.length, ...dispatch(ctx, projectId, stage, failed.map((m) => m.shotId!)) };
}

/**
 * שוטים שתוקנו בסטורי בורד (Claude שינה את הפרומפט) → תמונה חדשה לכל אחד, מהפרומפט המתוקן.
 * רק לשוט שכבר יש לו תמונה (בסטורי בורד ראשון התמונות נוצרות באישור). קליפ שנוצר מהתמונה הישנה מסומן להחלפה.
 * KIE: נוצרת תמונה חדשה מיד. Higgsfield: הטייק הישן מסומן לתיקון והשוטים נשלחים להרצה במסלול של הפרויקט.
 */
export function regenerateFixedShots(ctx: Ctx, projectId: string, shotIds: string[], actor = ctx.config.ownerName) {
  const p = getProject(ctx.db, projectId);
  if (!p) throw new NotFoundError('פרויקט');
  const { latest } = latestMedia(ctx, projectId);
  const done: string[] = [];
  let error = '';
  const at = ctx.now().toISOString();
  // שוט שהתמונה שלו בסטורי בורד היא תמונה שהועלתה לשוט (בלי טייק) — תמונה חדשה דרך Claude בהיגספילד
  const stale = stalePreviewShots(ctx, projectId);
  const previews = shotIds.filter((id) => stale.has(id));
  for (const id of shotIds) {
    if (stale.has(id)) continue;
    const shot = getShot(ctx.db, id);
    const m = latest.get(`frame:${id}`);
    if (!shot || !m || m.status === 'generating') continue;
    const note = shot.revisionNote.trim() || 'השוט תוקן';
    try {
      regenerateItem(ctx, m.id, note, actor, { freshPrompt: true });
    } catch (e) {
      // KIE לא מחובר / חריגה מהתקציב — לא נוגעים בשוט הזה, ממשיכים לאחרים
      error ||= e instanceof Error ? e.message : String(e);
      continue;
    }
    const clip = latest.get(`clip:${id}`);
    if (clip && (clip.status === 'ready' || clip.status === 'approved')) {
      ctx.db
        .prepare("UPDATE media SET status = 'rejected', note = ?, updated_at = ? WHERE id = ?")
        .run('התמונה של השוט תוקנה — צריך קליפ חדש', at, clip.id);
      ctx.db.prepare("UPDATE stage_gates SET approved_at = NULL, approved_by = NULL WHERE project_id = ? AND stage = 'animation'").run(projectId);
    }
    done.push(id);
  }
  let dispatched = done.length > 0 && p.settings.generator !== 'higgsfield';
  let deferred = false;
  if (done.length && p.settings.generator === 'higgsfield') {
    try {
      dispatch(ctx, projectId, 'images', done, 1, FIX_NOTE);
      dispatched = true;
    } catch (e) {
      // למשל הרצה אחרת של תמונות כבר רצה (קרדיטים) — הטייקים סומנו לתיקון, והשוטים נשלחים לבד כשההרצה תסתיים
      deferImages(ctx, projectId, done, false, e);
      deferred = true;
    }
  }
  if (previews.length) {
    if (p.settings.generator !== 'higgsfield') {
      error ||= 'תמונות הסטורי בורד שהועלו לשוטים נוצרות מחדש רק בהיגספילד — העלה תמונה חדשה לשוט';
    } else {
      done.push(...previews);
      try {
        // תמיד באנלימיטד: זו תמונת סטורי בורד, לא טייק הפקה — אין סיבה לבזבז קרדיטים
        requestAgentTask(ctx, projectId, { kind: 'hf_unlimited', stage: 'images', shotIds: previews, preview: true, note: PREVIEW_NOTE });
        dispatched = true;
      } catch (e) {
        deferImages(ctx, projectId, previews, true, e);
        deferred = true;
      }
    }
  }
  // נדחה — לא נכשל: זה ייצא לבד בדקה הקרובה שבה אפשר (retryDeferredShotImages)
  if (deferred && !dispatched) dispatched = true;
  return { count: done.length, dispatched, error, deferred };
}

/**
 * התמונה הראשונה של שוט שנוצר מבקשה. תמיד באנלימיטד, גם בפרויקט במסלול קרדיטים (כך אוהד ביקש).
 * סטורי בורד שעוד לא אושר: תמונת סטורי בורד. נפתח לעריכה אחרי אישור: טייק הפקה, כמו לשאר השוטים.
 */
export function requestNewShotImage(ctx: Ctx, projectId: string, shotId: string) {
  return requestAgentTask(ctx, projectId, { kind: 'hf_unlimited', stage: 'images', shotIds: [shotId], preview: !storyboardEditingAfterApproval(ctx, projectId) });
}

const FIX_NOTE = 'השוטים תוקנו בסטורי בורד — צור תמונה חדשה מהפרומפט המתוקן';
const PREVIEW_NOTE = 'השוטים תוקנו לפי ההערות — תמונה חדשה לסטורי בורד';

function deferImages(ctx: Ctx, projectId: string, shotIds: string[], preview: boolean, err: unknown) {
  const at = ctx.now().toISOString();
  const msg = err instanceof Error ? err.message : String(err);
  const ins = ctx.db.prepare(
    'INSERT INTO shot_image_retry (shot_id, project_id, preview, error, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(shot_id) DO UPDATE SET preview = excluded.preview, error = excluded.error',
  );
  for (const id of shotIds) ins.run(id, projectId, preview ? 1 : 0, msg.slice(0, 300), at);
}

/**
 * רשת ביטחון לתיקון מהכרטיס: שוט שתוקן והתמונה החדשה שלו לא יצאה (הרצה אחרת רצה באותו רגע) —
 * נשלח לבד ברגע שאפשר. רץ מהעובד כל דקה. שוט שכבר לא צריך תמונה (קיבל תמונה / נמחק / הסטורי בורד ננעל) יורד מהרשימה.
 */
export function retryDeferredShotImages(ctx: Ctx) {
  const rows = ctx.db.prepare('SELECT shot_id, project_id, preview FROM shot_image_retry ORDER BY created_at').all() as Array<{
    shot_id: string;
    project_id: string;
    preview: number;
  }>;
  const byProject = new Map<string, typeof rows>();
  for (const r of rows) byProject.set(r.project_id, [...(byProject.get(r.project_id) ?? []), r]);
  const drop = ctx.db.prepare('DELETE FROM shot_image_retry WHERE shot_id = ?');
  const sent: Array<{ projectId: string; shotIds: string[] }> = [];
  for (const [projectId, list] of byProject) {
    const p = getProject(ctx.db, projectId);
    if (!p || p.settings.generator !== 'higgsfield') {
      for (const r of list) drop.run(r.shot_id);
      continue;
    }
    // הטייס אחראי על ההרצות (תקציב, ניסיונות, QA) — אותו שוט לא נשלח משני מקומות
    if (autopilotActive(ctx, projectId)) continue;
    const needFrame = new Set((externalRequests(ctx, projectId).images as Array<{ shotId?: string }>).map((i) => i.shotId).filter(Boolean) as string[]);
    const stale = stalePreviewShots(ctx, projectId);
    for (const preview of [false, true]) {
      const group = list.filter((r) => !!r.preview === preview);
      if (!group.length) continue;
      const still = group.filter((r) => getShot(ctx.db, r.shot_id) && (preview ? stale.has(r.shot_id) : needFrame.has(r.shot_id)));
      for (const r of group) if (!still.includes(r)) drop.run(r.shot_id);
      if (!still.length) continue;
      const ids = still.map((r) => r.shot_id);
      try {
        if (preview) requestAgentTask(ctx, projectId, { kind: 'hf_unlimited', stage: 'images', shotIds: ids, preview: true, note: PREVIEW_NOTE });
        else dispatch(ctx, projectId, 'images', ids, 1, FIX_NOTE);
      } catch {
        continue; // עדיין יש הרצה פעילה — ננסה שוב בדקה הבאה
      }
      for (const id of ids) drop.run(id);
      sent.push({ projectId, shotIds: ids });
      const nums = ids.map((id) => getShot(ctx.db, id)?.number).filter(Boolean).join(', ');
      emit(ctx, { projectId, type: 'project.progress', actor: 'Claude', message: `השוטים ${nums} תוקנו — ההרצה הקודמת הסתיימה והתמונה החדשה נשלחה עכשיו`, payload: { shots: ids } });
    }
  }
  return sent;
}

/** "וריאציות": עוד כמה טייקים לאותו שוט, בלי לדחות את הקיים — ואז משווים ובוחרים */
export function variants(ctx: Ctx, mediaId: string, count: number) {
  const m = getMedia(ctx.db, mediaId);
  if (!m || !m.shotId) throw new NotFoundError('פריט');
  return dispatch(ctx, m.projectId, stageOf(m.kind), [m.shotId], Math.max(2, Math.min(4, count || 3)));
}
