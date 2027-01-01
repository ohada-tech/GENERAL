/**
 * אותה תמונה פעמיים באותו שוט (אוהד 31.12: "רגע אני רואה שכבר העלת עיבוד אז למה פעמיים"):
 * סשן העלה את הטייק עם הערה ומנוע, ואז העלה את אותו קובץ שוב כדי שיהיה התמונה של השוט.
 * קובץ זהה בייט-בייט לא נפתח כטייק שני: הטייק הקיים נשאר, עם ההערה והמנוע שלו, והופך לתמונה של השוט.
 */
import fs from 'node:fs';
import type { Media } from '@apos/shared';
import type { Ctx } from '../context.js';
import { json, tx } from '../db/db.js';
import { getMedia, getShot, listMedia } from '../db/repo.js';
import { emit } from '../workflow/events.js';
import { frameSignature, latestMedia } from '../workflow/production.js';

export interface SameTakeInput {
  shotId: string;
  data: Buffer;
  /** טייק נוסף לצד הנוכחי: לא מחליפים את התמונה של השוט */
  variant?: boolean;
  note?: string;
  prompt?: string;
}

function findSame(ctx: Ctx, projectId: string, shotId: string, data: Buffer): Media | null {
  const rows = ctx.db
    .prepare(
      `SELECT m.id, a.stored_path AS file FROM media m JOIN assets a ON a.id = m.asset_id
        WHERE m.project_id = ? AND m.kind = 'frame' AND m.shot_id = ? AND a.size = ? AND m.status IN ('ready', 'approved', 'rejected')
        ORDER BY m.status = 'rejected', m.version DESC`,
    )
    .all(projectId, shotId, data.length) as Array<{ id: string; file: string }>;
  const hit = rows.find((r) => fs.existsSync(r.file) && fs.readFileSync(r.file).equals(data));
  return hit ? getMedia(ctx.db, hit.id) : null;
}

/** מחזיר את הטייק הקיים אם זה אותו קובץ בדיוק, או null אם זו תמונה חדשה */
export function reuseSameFrame(ctx: Ctx, projectId: string, input: SameTakeInput): Media | null {
  const same = findSame(ctx, projectId, input.shotId, input.data);
  if (!same) return null;
  const shot = getShot(ctx.db, input.shotId);
  if (!shot || shot.projectId !== projectId) return null;
  const at = ctx.now().toISOString();
  return tx(ctx.db, () => {
    // פרטים שהגיעו עכשיו משלימים רק מה שחסר. הערה קיימת (למשל ממצאי QA) לא נדרסת
    ctx.db
      .prepare("UPDATE media SET note = CASE WHEN note = '' THEN ? ELSE note END, prompt = CASE WHEN prompt = '' THEN ? ELSE prompt END WHERE id = ?")
      .run(input.note ?? '', input.prompt ?? '', same.id);
    const current = latestMedia(ctx, projectId).latest.get(`frame:${input.shotId}`);
    const isCurrent = current?.id === same.id && same.status !== 'rejected';
    if (input.variant || isCurrent) return getMedia(ctx.db, same.id)!;
    // כמו העלאה רגילה: התמונה הקודמת מוחלפת, והשלב חוזר לבדיקה. הטייק לא מאושר לבד
    for (const m of listMedia(ctx.db, projectId, 'frame'))
      if (m.shotId === input.shotId && m.id !== same.id && m.id === current?.id && (m.status === 'ready' || m.status === 'approved'))
        ctx.db.prepare("UPDATE media SET status = 'rejected', updated_at = ? WHERE id = ?").run(at, m.id);
    const { besideApproved: _, ...params } = same.params as Record<string, unknown>;
    ctx.db
      .prepare("UPDATE media SET status = 'ready', params = ?, updated_at = ? WHERE id = ?")
      .run(json({ ...params, pickedAt: at, shotSignature: frameSignature(shot) }), at, same.id);
    ctx.db.prepare("UPDATE stage_gates SET approved_at = NULL, approved_by = NULL WHERE project_id = ? AND stage = 'images'").run(projectId);
    emit(ctx, {
      projectId,
      type: 'media.updated',
      actor: ctx.config.ownerName,
      message: `טייק v${same.version} הוא שוב התמונה של שוט ${shot.number} (אותו קובץ הועלה שוב, לא נוצר כפול)`,
      payload: { mediaId: same.id, kind: 'frame', shotId: input.shotId },
    });
    return getMedia(ctx.db, same.id)!;
  });
}
