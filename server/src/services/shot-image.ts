/**
 * החלפת התמונה של שוט — ידנית (העלאת קובץ) או מ-PHOTOEDIT (כל שמירה בענן של מסמך שמקושר לשוט).
 * התמונה נכנסת למקום שהסטורי בורד באמת מציג:
 *  - לשוט יש כבר תמונה מההפקה, או שהסטורי בורד מאושר → גרסה חדשה של התמונה (frame), שמחליפה את הקודמת;
 *  - סטורי בורד בטיוטה בלי תמונה מההפקה → התמונה שהועלתה לשוט (previewAssetId).
 * מ-PHOTOEDIT: שמירות חוזרות של אותו מסמך מעדכנות את אותה גרסה (לא גרסה חדשה בכל שמירה אוטומטית),
 * עד שהגרסה אושרה — אז השמירה הבאה פותחת גרסה חדשה והמאושרת נשארת כמו שהיא.
 */
import fs from 'node:fs';
import path from 'node:path';
import { GateError, NotFoundError, type Ctx } from '../context.js';
import { now, tx, uid } from '../db/db.js';
import { currentStoryboard, getShot, getStoryboard } from '../db/repo.js';
import { addExternalMedia, latestMedia } from '../workflow/production.js';
import { updateShot } from '../workflow/commands.js';
import { emit } from '../workflow/events.js';
import { reuseSameFrame } from './same-take.js';

export interface ShotImageInput {
  data: Buffer;
  mime: string;
  filename: string;
  /** מסמך PHOTOEDIT שממנו הגיעה התמונה */
  photoeditDocId?: string;
}

const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

function writeAsset(ctx: Ctx, projectId: string, input: ShotImageInput, kind: string) {
  const id = uid();
  const dir = path.join(ctx.config.dataDir, 'uploads', projectId, kind.startsWith('media:') ? 'media' : '');
  fs.mkdirSync(dir, { recursive: true });
  const ext = EXT[input.mime] ?? (input.filename.split('.').pop() || 'png');
  const stored = path.join(dir, `${id}-shot.${ext}`);
  fs.writeFileSync(stored, input.data);
  ctx.db
    .prepare('INSERT INTO assets (id, project_id, filename, stored_path, mime, size, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, projectId, input.filename, stored, input.mime, input.data.length, kind, now());
  return id;
}

/** שמירה קודמת של אותו מסמך PHOTOEDIT שכבר לא בשימוש — נמחקת כדי ששמירה אוטומטית לא תמלא את הדיסק */
function dropOldPhotoeditAsset(ctx: Ctx, assetId: string | null | undefined) {
  if (!assetId) return;
  const row = ctx.db.prepare('SELECT stored_path, filename FROM assets WHERE id = ?').get(assetId) as { stored_path: string; filename: string } | undefined;
  if (!row || !row.filename.startsWith('photoedit-')) return;
  const used =
    ctx.db.prepare('SELECT 1 FROM media WHERE asset_id = ? LIMIT 1').get(assetId) ||
    ctx.db.prepare('SELECT 1 FROM shots WHERE preview_asset_id = ? LIMIT 1').get(assetId);
  if (used) return;
  ctx.db.prepare('DELETE FROM assets WHERE id = ?').run(assetId);
  fs.rmSync(row.stored_path, { force: true });
}

export function setShotImage(ctx: Ctx, shotId: string, input: ShotImageInput) {
  const shot = getShot(ctx.db, shotId);
  if (!shot) throw new NotFoundError('שוט');
  if (!input.mime.startsWith('image/')) throw new GateError('צריך קובץ תמונה', 400);
  const sb = getStoryboard(ctx.db, shot.storyboardId);
  if (!sb || sb.status === 'superseded' || currentStoryboard(ctx.db, shot.projectId)?.id !== sb.id) {
    throw new GateError('זו גרסת סטורי בורד ישנה — לקריאה בלבד');
  }
  const frame = latestMedia(ctx, shot.projectId).latest.get(`frame:${shotId}`);
  const hasFrame = !!frame && frame.status !== 'failed';

  if (hasFrame || sb.status === 'approved') {
    // אותו מסמך PHOTOEDIT, גרסה שעוד לא אושרה: מעדכנים אותה במקום
    const fromSameDoc = input.photoeditDocId && frame && (frame.params as { photoeditDocId?: string }).photoeditDocId === input.photoeditDocId;
    if (fromSameDoc && frame!.status === 'ready') {
      return tx(ctx.db, () => {
        const assetId = writeAsset(ctx, shot.projectId, input, 'media:frame');
        const old = frame!.assetId;
        ctx.db.prepare('UPDATE media SET asset_id = ?, updated_at = ? WHERE id = ?').run(assetId, now(), frame!.id);
        dropOldPhotoeditAsset(ctx, old);
        emit(ctx, {
          projectId: shot.projectId,
          type: 'media.updated',
          actor: ctx.config.ownerName,
          message: `התמונה של שוט ${shot.number} עודכנה מ-PHOTOEDIT`,
          payload: { mediaId: frame!.id, shotId, photoeditDocId: input.photoeditDocId },
        });
        return { target: 'frame' as const, mediaId: frame!.id };
      });
    }
    // אותו קובץ כבר יושב כטייק בשוט: הטייק הקיים נבחר, בלי עותק שני
    const same = input.photoeditDocId ? null : reuseSameFrame(ctx, shot.projectId, { shotId, data: input.data });
    if (same) return { target: 'frame' as const, mediaId: same.id, reused: true };
    const m = addExternalMedia(ctx, shot.projectId, {
      kind: 'frame',
      shotId,
      data: input.data,
      mime: input.mime,
      filename: input.filename,
      source: 'manual',
      model: input.photoeditDocId ? 'PHOTOEDIT' : undefined,
      extra: input.photoeditDocId ? { photoeditDocId: input.photoeditDocId } : undefined,
    });
    return { target: 'frame' as const, mediaId: m.id };
  }

  // סטורי בורד בטיוטה בלי תמונה מההפקה: התמונה שהועלתה לשוט
  const assetId = tx(ctx.db, () => writeAsset(ctx, shot.projectId, input, 'shot_image'));
  const old = shot.previewAssetId;
  updateShot(ctx, shotId, { previewAssetId: assetId });
  if (input.photoeditDocId) dropOldPhotoeditAsset(ctx, old);
  return { target: 'preview' as const, assetId };
}
