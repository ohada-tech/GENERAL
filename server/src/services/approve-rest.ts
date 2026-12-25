import { GateError, NotFoundError, type Ctx } from '../context.js';
import { tx } from '../db/db.js';
import { currentStoryboard, getProject, listShots } from '../db/repo.js';
import { activeShotFixes } from '../workflow/commands.js';
import { emit } from '../workflow/events.js';
import { latestMedia, outdatedFrameShots } from '../workflow/production.js';
import { pendingImageShots } from './agent-tasks.js';

/**
 * "מה שלא ביקשתי עליו תיקון, תראה את זה כמאושר" (אוהד 22.12): התמונות של הסטורי בורד הנוכחי שמחכות לאישור,
 * חוץ מכל מה שדורש עין: שוט עם הערה פתוחה, תמונה ישנה, תמונה שנוצרה אחרי תיקון, תמונה שנפסלה ב-QA או שוט שתמונה חדשה שלו בדרך.
 */
export function restToApprove(ctx: Ctx, projectId: string): { ids: string[]; left: number } {
  const sb = currentStoryboard(ctx.db, projectId);
  if (!sb) return { ids: [], left: 0 };
  const { latest } = latestMedia(ctx, projectId);
  const outdated = outdatedFrameShots(ctx, projectId);
  const queued = pendingImageShots(ctx, projectId);
  const fixing = activeShotFixes(ctx, projectId);
  const asked = ctx.db.prepare("SELECT 1 FROM events WHERE project_id = ? AND type = 'shot.revision_requested' AND json_extract(payload, '$.shotId') = ? AND created_at <= ? LIMIT 1");
  const ids: string[] = [];
  let left = 0;
  for (const s of listShots(ctx.db, sb.id)) {
    const m = latest.get(`frame:${s.id}`);
    if (!m || m.status !== 'ready') continue;
    const needsEye =
      s.approval === 'needs_revision' ||
      outdated.has(s.id) ||
      queued.has(s.id) ||
      fixing.has(s.id) ||
      (m.params as { qa?: { verdict?: string } }).qa?.verdict === 'fail' ||
      !!asked.get(projectId, s.id, m.createdAt);
    if (needsEye) left++;
    else ids.push(m.id);
  }
  return { ids, left };
}

export function approveRest(ctx: Ctx, projectId: string) {
  if (!getProject(ctx.db, projectId)) throw new NotFoundError('פרויקט');
  const { ids, left } = restToApprove(ctx, projectId);
  if (!ids.length) throw new GateError('אין תמונות שמחכות לאישור בלי הערה פתוחה');
  const at = ctx.now().toISOString();
  tx(ctx.db, () => {
    for (const id of ids) ctx.db.prepare("UPDATE media SET status = 'approved', updated_at = ? WHERE id = ?").run(at, id);
    emit(ctx, { projectId, type: 'media.approved', actor: ctx.config.ownerName, message: `אושרו ${ids.length} תמונות שלא ביקשת לתקן`, payload: { count: ids.length, mediaIds: ids } });
  });
  return { approved: ids.length, left };
}
