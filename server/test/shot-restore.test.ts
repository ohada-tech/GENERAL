import { describe, expect, it } from 'vitest';

async function setup() {
  const { currentStoryboard, listScripts, listShots } = await import('../src/db/repo.js');
  const { drain } = await import('../src/jobs/worker.js');
  const cmd = await import('../src/workflow/commands.js');
  const prod = await import('../src/workflow/production.js');
  const { makeCtx, projectWithBrief, sampleMedia } = await import('./helpers.js');
  const ctx = makeCtx();
  const p = projectWithBrief(ctx);
  cmd.completeBrief(ctx, p.id);
  await drain(ctx);
  const v = listScripts(ctx.db, p.id)[0];
  cmd.approveScriptInternal(ctx, v.id);
  cmd.recordClientApproval(ctx, v.id, { approvedBy: 'לקוח' });
  await drain(ctx);
  const sbId = currentStoryboard(ctx.db, p.id)!.id;
  let shots = listShots(ctx.db, sbId);
  while (shots.length < 3) {
    cmd.addShot(ctx, p.id, {});
    shots = listShots(ctx.db, sbId);
  }
  cmd.updateShot(ctx, shots[1].id, { action: 'שוט אמצעי', narration: '' });
  cmd.approveAllShots(ctx, p.id);
  cmd.approveStoryboard(ctx, p.id);
  const sid = shots[1].id;
  for (const f of ['a.png', 'b.png'])
    prod.addExternalMedia(ctx, p.id, { kind: 'frame', shotId: sid, data: sampleMedia().png, mime: 'image/png', filename: f, model: 'Nano Banana Pro' });
  return { ctx, p, sbId, sid, cmd, listShots };
}

describe('החזרת שוט שנמחק', () => {
  it('מחיקה חדשה: השוט חוזר לאותו מקום עם כל הטייקים', async () => {
    const { ctx, p, sbId, sid, cmd, listShots } = await setup();
    const count = listShots(ctx.db, sbId).length;
    const takes = (ctx.db.prepare('SELECT COUNT(*) AS n FROM media WHERE shot_id = ?').get(sid) as { n: number }).n;
    expect(takes).toBeGreaterThanOrEqual(2);
    cmd.deleteShot(ctx, sid);
    expect(listShots(ctx.db, sbId).length).toBe(count - 1);
    const { restoreDeletedShot } = await import('../src/workflow/shot-restore.js');
    const r = restoreDeletedShot(ctx, p.id, sid);
    expect(r.shot.number).toBe(2);
    expect(r.shot.action).toBe('שוט אמצעי');
    expect(r.restoredMedia).toBe(takes);
    const after = listShots(ctx.db, sbId);
    expect(after.length).toBe(count);
    expect(after.map((s) => s.number)).toEqual(after.map((_, i) => i + 1));
  });

  it('מחיקה ישנה בלי עותק: השדות מהבקשה, והטייקים מתחברים לקבצים שנשארו', async () => {
    const { ctx, p, sid, cmd } = await setup();
    cmd.deleteShot(ctx, sid);
    // כמו מחיקה מלפני התיקון: באירוע אין עותק
    ctx.db.prepare("UPDATE events SET payload = json_remove(payload, '$.restore') WHERE type = 'shot.deleted'").run();
    const { restoreDeletedShot } = await import('../src/workflow/shot-restore.js');
    const r = restoreDeletedShot(ctx, p.id, sid, { fields: { action: 'שוט אמצעי ששוחזר', durationSec: 4 }, number: 2 });
    expect(r.shot.number).toBe(2);
    expect(r.shot.action).toBe('שוט אמצעי ששוחזר');
    expect(r.restoredMedia).toBe(2);
    const media = ctx.db.prepare('SELECT status, asset_id FROM media WHERE shot_id = ? ORDER BY version').all(sid) as { status: string; asset_id: string }[];
    expect(media.map((m) => m.status)).toEqual(['rejected', 'ready']);
    expect(media.every((m) => !!m.asset_id)).toBe(true);
    expect(r.shot.previewAssetId).toBe(media[1].asset_id);
  });
});
