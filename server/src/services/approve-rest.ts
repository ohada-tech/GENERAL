import { GateError, NotFoundError, type Ctx } from '../context.js';
import { tx } from '../db/db.js';
import { currentStoryboard, getProject, listShots } from '../db/repo.js';
import { activeShotFixes, setShotApproval } from '../workflow/commands.js';
import { emit } from '../workflow/events.js';
import { latestMedia, outdatedFrameShots, stalePreviewShots } from '../workflow/production.js';
import { pendingImageShots } from './agent-tasks.js';

export interface RestToApprove {
  /** השוטים שיאושרו: התמונה שלהם מחכה, או שהשוט עצמו מחכה */
  shots: string[];
  /** הטייקים של אותם שוטים שעוד לא אושרו */
  ids: string[];
  /** שוטים עם תמונה שנשארים לבדיקה */
  left: number;
}

/**
 * "מה שלא ביקשתי עליו תיקון, תראה את זה כמאושר" (אוהד 22.12): השוטים בסטורי בורד הנוכחי שיש להם תמונה ומחכים לאישור.
 * התמונה היא טייק, או תמונה שצורפה לשוט עצמו (כך עולים הסטורי בורדים מהסשנים).
 * נשאר לבדיקה: הערה פתוחה, תמונה ישנה, תמונה אחרי תיקון, פסילה ב-QA, טייק שנדחה או נכשל, ושוט שתמונה חדשה שלו בדרך.
 */
export function restToApprove(ctx: Ctx, projectId: string): RestToApprove {
  const out: RestToApprove = { shots: [], ids: [], left: 0 };
  const sb = currentStoryboard(ctx.db, projectId);
  if (!sb) return out;
  const { latest } = latestMedia(ctx, projectId);
  const busy = [outdatedFrameShots(ctx, projectId), stalePreviewShots(ctx, projectId), pendingImageShots(ctx, projectId), activeShotFixes(ctx, projectId)];
  const asked = ctx.db.prepare("SELECT 1 FROM events WHERE project_id = ? AND type = 'shot.revision_requested' AND json_extract(payload, '$.shotId') = ? LIMIT 1");
  for (const s of listShots(ctx.db, sb.id)) {
    const m = latest.get(`frame:${s.id}`);
    if (!m && !s.previewAssetId) continue;
    // שוט אפשר לאשר רק בסטורי בורד פתוח; במאושר — רק את הטייק
    const shotWaits = sb.status === 'draft' && s.approval !== 'approved';
    if (!shotWaits && m?.status !== 'ready') continue;
    const needsEye =
      s.approval === 'needs_revision' ||
      busy.some((b) => b.has(s.id)) ||
      (!!m && m.status !== 'ready' && m.status !== 'approved') ||
      (m?.params as { qa?: { verdict?: string } } | undefined)?.qa?.verdict === 'fail' ||
      !!asked.get(projectId, s.id);
    if (needsEye) {
      out.left++;
      continue;
    }
    out.shots.push(s.id);
    if (m?.status === 'ready') out.ids.push(m.id);
  }
  return out;
}

export function approveRest(ctx: Ctx, projectId: string) {
  if (!getProject(ctx.db, projectId)) throw new NotFoundError('פרויקט');
  const { shots, ids, left } = restToApprove(ctx, projectId);
  if (!shots.length) throw new GateError('אין תמונות שמחכות לאישור בלי הערה פתוחה');
  const sb = currentStoryboard(ctx.db, projectId)!;
  if (sb.status === 'draft') for (const s of listShots(ctx.db, sb.id)) if (shots.includes(s.id) && s.approval !== 'approved') setShotApproval(ctx, s.id, 'approved');
  const at = ctx.now().toISOString();
  tx(ctx.db, () => {
    for (const id of ids) ctx.db.prepare("UPDATE media SET status = 'approved', updated_at = ? WHERE id = ?").run(at, id);
    emit(ctx, { projectId, type: 'media.approved', actor: ctx.config.ownerName, message: `אושרו ${shots.length} שוטים שלא ביקשת לתקן`, payload: { count: shots.length, shotIds: shots, mediaIds: ids } });
  });
  return { approved: shots.length, left };
}
