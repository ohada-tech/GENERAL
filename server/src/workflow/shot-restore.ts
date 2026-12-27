/**
 * החזרת שוט שנמחק. מחיקת שוט מוחקת ב-CASCADE גם את הטייקים והרפרנסים שלו, אבל הקבצים (assets) נשארים.
 * - מחיקה חדשה שומרת באירוע shot.deleted עותק מלא (שוט, טייקים, רפרנסים, והשוט שקיבל את הקריינות) — מחזירים ממנו.
 * - מחיקה ישנה בלי עותק: בונים את השוט מהשדות שנשלחו, ומחברים מחדש את קבצי הטייקים שנשארו יתומים
 *   לפי אירועי media.ready של השוט (אותו mediaId, אותו מנוע, לפי זמן היצירה).
 */
import { shotFieldsSchema } from '@apos/shared';
import { GateError, NotFoundError, type Ctx } from '../context.js';
import { json, tx } from '../db/db.js';
import { currentStoryboard, getShot, getStoryboard, listAllShots } from '../db/repo.js';
import { emit } from './events.js';

type Row = Record<string, unknown>;
const ts = (ctx: Ctx) => ctx.now().toISOString();

function insertRow(ctx: Ctx, table: 'shots' | 'media' | 'refs', row: Row) {
  const cols = (ctx.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  const keys = Object.keys(row).filter((k) => cols.includes(k));
  ctx.db
    .prepare(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
    .run(...keys.map((k) => row[k] as string | number | null));
}

function placeAt(ctx: Ctx, storyboardId: string, shotId: string, number: number) {
  const ids = listAllShots(ctx.db, storyboardId)
    .map((s) => s.id)
    .filter((id) => id !== shotId);
  ids.splice(Math.max(0, Math.min(ids.length, number - 1)), 0, shotId);
  const up = ctx.db.prepare('UPDATE shots SET number = ? WHERE id = ?');
  ids.forEach((id, i) => up.run(-(i + 1), id));
  ids.forEach((id, i) => up.run(i + 1, id));
}

function assetExists(ctx: Ctx, id: unknown) {
  return typeof id === 'string' && !!ctx.db.prepare('SELECT 1 FROM assets WHERE id = ?').get(id);
}

export function restoreDeletedShot(ctx: Ctx, projectId: string, shotId: string, input: { fields?: unknown; number?: number } = {}) {
  if (getShot(ctx.db, shotId)) throw new GateError('השוט לא מחוק', 400);
  const ev = ctx.db
    .prepare("SELECT payload, message, created_at FROM events WHERE project_id = ? AND type = 'shot.deleted' AND json_extract(payload, '$.shotId') = ? ORDER BY created_at DESC LIMIT 1")
    .get(projectId, shotId) as { payload: string; message: string; created_at: string } | undefined;
  if (!ev) throw new NotFoundError('מחיקה של השוט');
  const payload = JSON.parse(ev.payload) as { restore?: { shot: Row; media: Row[]; refs: Row[]; neighbor?: { id: string; before: string; after: string } } };
  const deletedNumber = Number(/שוט (\d+)/.exec(ev.message)?.[1] ?? 0);
  const snap = payload.restore;

  const sb = (snap && getStoryboard(ctx.db, String(snap.shot.storyboard_id))) || currentStoryboard(ctx.db, projectId);
  if (!sb) throw new GateError('אין סטורי בורד');
  const number = input.number || (snap ? Number(snap.shot.number) : deletedNumber) || listAllShots(ctx.db, sb.id).length + 1;

  return tx(ctx.db, () => {
    let restoredMedia = 0;
    if (snap) {
      insertRow(ctx, 'shots', { ...snap.shot, storyboard_id: sb.id, number: -9999, preview_asset_id: assetExists(ctx, snap.shot.preview_asset_id) ? snap.shot.preview_asset_id : null });
      for (const m of snap.media) {
        if (ctx.db.prepare('SELECT 1 FROM media WHERE id = ?').get(m.id as string)) continue;
        insertRow(ctx, 'media', { ...m, asset_id: assetExists(ctx, m.asset_id) ? m.asset_id : null });
        restoredMedia++;
      }
      for (const r of snap.refs) if (!ctx.db.prepare('SELECT 1 FROM refs WHERE id = ?').get(r.id as string)) insertRow(ctx, 'refs', r);
      // הקריינות שעברה לשוט סמוך חוזרת — רק אם השוט הסמוך לא נערך מאז
      const n = snap.neighbor;
      if (n) {
        const cur = ctx.db.prepare('SELECT fields FROM shots WHERE id = ?').get(n.id) as { fields: string } | undefined;
        if (cur && cur.fields === n.after) ctx.db.prepare('UPDATE shots SET fields = ?, updated_at = ? WHERE id = ?').run(n.before, ts(ctx), n.id);
      }
    } else {
      // מחיקה ישנה: השדות מגיעים בבקשה; את הטייקים מחברים מחדש לקבצים שנשארו
      if (!input.fields) throw new GateError('המחיקה ישנה ואין לה עותק — צריך לשלוח את שדות השוט (fields)', 400);
      const fields = shotFieldsSchema.parse(input.fields);
      const takes = (
        ctx.db
          .prepare("SELECT payload, message, created_at FROM events WHERE project_id = ? AND type = 'media.ready' AND json_extract(payload, '$.shotId') = ? ORDER BY created_at ASC")
          .all(projectId, shotId) as { payload: string; message: string; created_at: string }[]
      ).map((e) => ({ ...(JSON.parse(e.payload) as { mediaId: string; kind: string; source?: string; hfCredits?: number | null }), message: e.message, at: e.created_at }));
      const orphans = ctx.db
        .prepare(
          `SELECT id, kind, created_at FROM assets a WHERE project_id = ? AND kind LIKE 'media:%'
             AND NOT EXISTS (SELECT 1 FROM media m WHERE m.asset_id = a.id)
             AND NOT EXISTS (SELECT 1 FROM shots s WHERE s.preview_asset_id = a.id)`,
        )
        .all(projectId) as { id: string; kind: string; created_at: string }[];
      const used = new Set<string>();
      const matched: { take: (typeof takes)[number]; assetId: string }[] = [];
      for (const t of takes) {
        if (ctx.db.prepare('SELECT 1 FROM media WHERE id = ?').get(t.mediaId)) continue;
        const at = Date.parse(t.at);
        let best: { id: string; d: number } | null = null;
        for (const a of orphans) {
          if (used.has(a.id) || a.kind !== `media:${t.kind}`) continue;
          const d = Math.abs(Date.parse(a.created_at) - at);
          if (d <= 10_000 && (!best || d < best.d)) best = { id: a.id, d };
        }
        if (best) {
          used.add(best.id);
          matched.push({ take: t, assetId: best.id });
        }
      }
      const preview = matched.filter((m) => m.take.kind === 'frame').at(-1)?.assetId ?? null;
      ctx.db
        .prepare("INSERT INTO shots (id, storyboard_id, project_id, number, fields, approval, preview_asset_id, updated_at) VALUES (?, ?, ?, -9999, ?, 'approved', ?, ?)")
        .run(shotId, sb.id, projectId, json(fields), preview, ts(ctx));
      const lastOfKind = new Map(matched.map((m) => [m.take.kind, m.take.mediaId]));
      const version = new Map<string, number>();
      for (const { take, assetId } of matched) {
        const v = (version.get(take.kind) ?? 0) + 1;
        version.set(take.kind, v);
        const source = take.source || 'manual';
        const model = take.message.split(' · ').slice(1).join(' · ') || 'הועלה ידנית';
        ctx.db
          .prepare(
            `INSERT INTO media (id, project_id, shot_id, kind, version, status, provider, model, prompt, params, asset_id, note, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, '', ?, ?)`,
          )
          .run(
            take.mediaId,
            projectId,
            shotId,
            take.kind,
            v,
            lastOfKind.get(take.kind) === take.mediaId ? 'ready' : 'rejected',
            source.startsWith('higgsfield') ? 'higgsfield' : 'manual',
            model,
            json({ source, hfCredits: take.hfCredits ?? null, restored: true }),
            assetId,
            take.at,
            take.at,
          );
        restoredMedia++;
      }
    }
    placeAt(ctx, sb.id, shotId, number);
    const shot = getShot(ctx.db, shotId)!;
    emit(ctx, {
      projectId,
      type: 'shot.restored',
      actor: ctx.config.ownerName,
      message: `שוט ${shot.number} הוחזר אחרי מחיקה${restoredMedia ? ` עם ${restoredMedia} טייקים` : ''}`,
      payload: { shotId, restoredMedia },
    });
    return { shot, restoredMedia };
  });
}
