/**
 * טייק ← שוט חדש (אוהד 14–15.12: "לבחור טייק ולפתוח אותו כעוד שוט בסצנה, בלחיצת כפתור").
 * הטייק שנבחר (תמונה או הנפשה) נכנס לשוט חדש מיד אחרי השוט שלו, באותה סצנה:
 *  - השדות של השוט המקורי מועתקים (תיאור, מצלמה, פרומפטים), בלי קריינות — הקריינות נשארת בשוט המקורי;
 *  - אורך 2 שניות (המינימום לשוט), ובלי ליפסינק;
 *  - הקובץ של הטייק מועתק לקובץ חדש (מחיקת טייק באחד השוטים לא פוגעת בשני), כטייק v1 של השוט החדש;
 *  - הנפשה: גם התמונה הנוכחית של השוט המקורי מועתקת, כדי שלשוט החדש תהיה תמונה בסטורי בורד.
 * הטייק המקורי נשאר בשוט שלו בלי שינוי. בלי ג'נרציה ובלי עלות.
 * בסטורי בורד מאושר השוט נכנס מאושר (כמו החזרת שוט שנמחק), ולא נפתח מחדש — כדי שלא תרוץ ג'נרציה לשוטים אחרים.
 */
import fs from 'node:fs';
import path from 'node:path';
import { shotFieldsSchema } from '@apos/shared';
import { GateError, NotFoundError, type Ctx } from '../context.js';
import { json, tx, uid } from '../db/db.js';
import { currentStoryboard, getShot, getStoryboard, listAllShots } from '../db/repo.js';
import { emit } from './events.js';
import { frameSignature, latestMedia } from './production.js';

const ts = (ctx: Ctx) => ctx.now().toISOString();

interface MediaRow {
  id: string;
  project_id: string;
  shot_id: string | null;
  kind: string;
  version: number;
  status: string;
  provider: string;
  model: string;
  prompt: string;
  params: string;
  asset_id: string | null;
}

interface AssetRow {
  id: string;
  filename: string;
  stored_path: string;
  mime: string;
}

function copyAsset(ctx: Ctx, projectId: string, assetId: string | null, kind: string) {
  const a = assetId ? (ctx.db.prepare('SELECT id, filename, stored_path, mime FROM assets WHERE id = ?').get(assetId) as AssetRow | undefined) : undefined;
  if (!a || !fs.existsSync(a.stored_path)) throw new GateError('הקובץ של הטייק לא נמצא בשרת', 400);
  const id = uid();
  const dir = path.join(ctx.config.dataDir, 'uploads', projectId, 'media');
  fs.mkdirSync(dir, { recursive: true });
  const ext = path.extname(a.stored_path) || '.bin';
  const stored = path.join(dir, `${kind}-${id}${ext}`);
  fs.copyFileSync(a.stored_path, stored);
  ctx.db
    .prepare('INSERT INTO assets (id, project_id, filename, stored_path, mime, size, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, projectId, a.filename, stored, a.mime, fs.statSync(stored).size, `media:${kind}`, ts(ctx));
  return id;
}

export function takeToNewShot(ctx: Ctx, mediaId: string) {
  const m = ctx.db.prepare('SELECT * FROM media WHERE id = ?').get(mediaId) as MediaRow | undefined;
  if (!m) throw new NotFoundError('טייק');
  if (!['frame', 'clip', 'lipsync'].includes(m.kind) || !m.shot_id) throw new GateError('אפשר לפתוח שוט חדש רק מטייק של תמונה או הנפשה', 400);
  if (m.status === 'generating' || m.status === 'failed' || !m.asset_id) throw new GateError('הטייק עוד לא מוכן', 400);
  const src = getShot(ctx.db, m.shot_id);
  if (!src) throw new NotFoundError('שוט');
  const sb = getStoryboard(ctx.db, src.storyboardId);
  if (!sb || sb.status === 'superseded' || currentStoryboard(ctx.db, src.projectId)?.id !== sb.id) {
    throw new GateError('זו גרסת סטורי בורד ישנה — לקריאה בלבד');
  }
  const projectId = src.projectId;
  // התמונה של השוט המקורי — לשוט החדש מהנפשה, כדי שיהיה לו פריים בסטורי בורד
  const srcFrame = m.kind === 'frame' ? null : latestMedia(ctx, projectId).latest.get(`frame:${src.id}`);

  return tx(ctx.db, () => {
    const { id: _i, storyboardId: _s, projectId: _p, number: _n, approval: _a, revisionNote: _r, previewAssetId: _pa, updatedAt: _u, ...rest } = src;
    const fields = shotFieldsSchema.parse({ ...rest, narration: '', durationSec: 2, lipsync: false });
    const shotId = uid();
    const approval = sb.status === 'approved' ? 'approved' : 'pending';
    ctx.db
      .prepare('INSERT INTO shots (id, storyboard_id, project_id, number, fields, approval, updated_at) VALUES (?, ?, ?, -9999, ?, ?, ?)')
      .run(shotId, sb.id, projectId, json(fields), approval, ts(ctx));
    // מיד אחרי השוט המקורי
    const ids = listAllShots(ctx.db, sb.id)
      .map((s) => s.id)
      .filter((id) => id !== shotId);
    ids.splice(ids.indexOf(src.id) + 1, 0, shotId);
    const up = ctx.db.prepare('UPDATE shots SET number = ? WHERE id = ?');
    ids.forEach((id, i) => up.run(-(i + 1), id));
    ids.forEach((id, i) => up.run(i + 1, id));
    const shot = getShot(ctx.db, shotId)!;
    const signature = frameSignature(shot);

    const addTake = (from: { kind: string; version: number; provider: string; model: string; prompt: string; params: string; asset_id: string | null; id: string }) => {
      const assetId = copyAsset(ctx, projectId, from.asset_id, from.kind);
      const id = uid();
      const old = JSON.parse(from.params || '{}') as Record<string, unknown>;
      ctx.db
        .prepare(
          `INSERT INTO media (id, project_id, shot_id, kind, version, status, provider, model, prompt, params, asset_id, note, created_at, updated_at)
           VALUES (?, ?, ?, ?, 1, 'ready', ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          projectId,
          shotId,
          from.kind,
          from.provider,
          from.model,
          from.prompt ?? '',
          json({ ...old, besideApproved: undefined, shotSignature: signature, fromTake: { mediaId: from.id, shotId: src.id, shotNumber: src.number, version: from.version } }),
          assetId,
          `נפתח מטייק v${from.version} של שוט ${src.number}`,
          ts(ctx),
          ts(ctx),
        );
      return { id, assetId };
    };

    const take = addTake(m);
    const frameAsset = m.kind === 'frame' ? take.assetId : srcFrame && srcFrame.status !== 'failed' && srcFrame.assetId ? addTake(ctx.db.prepare('SELECT * FROM media WHERE id = ?').get(srcFrame.id) as unknown as MediaRow).assetId : null;
    if (frameAsset) ctx.db.prepare('UPDATE shots SET preview_asset_id = ? WHERE id = ?').run(frameAsset, shotId);

    const kindHe = m.kind === 'frame' ? 'תמונה' : 'הנפשה';
    emit(ctx, {
      projectId,
      type: 'shot.added',
      actor: ctx.config.ownerName,
      message: `נוסף שוט ${shot.number} מטייק v${m.version} (${kindHe}) של שוט ${src.number}`,
      payload: { shotId, fromMediaId: m.id, fromShotId: src.id, mediaId: take.id },
    });
    return { shot: getShot(ctx.db, shotId)!, mediaId: take.id };
  });
}
