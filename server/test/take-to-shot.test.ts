import fs from 'node:fs';
import { describe, expect, it } from 'vitest';

async function setup() {
  const { currentStoryboard, listScripts, listShots, getStoryboard } = await import('../src/db/repo.js');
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
  cmd.updateShot(ctx, shots[1].id, { action: 'שוט אמצעי', narration: 'הקריינות של השוט', sceneIndex: 1, durationSec: 5 });
  cmd.approveAllShots(ctx, p.id);
  cmd.approveStoryboard(ctx, p.id);
  const sid = shots[1].id;
  const media = [];
  for (const f of ['a.png', 'b.png'])
    media.push(prod.addExternalMedia(ctx, p.id, { kind: 'frame', shotId: sid, data: sampleMedia().png, mime: 'image/png', filename: f, model: 'Nano Banana Pro' }));
  return { ctx, p, sbId, sid, media, listShots, getStoryboard, prod, sampleMedia };
}

describe('טייק ← שוט חדש', () => {
  it('טייק תמונה נפתח כשוט חדש מיד אחרי השוט שלו, באותה סצנה, בלי קריינות', async () => {
    const { ctx, sbId, sid, media, listShots, getStoryboard } = await setup();
    const before = listShots(ctx.db, sbId);
    const srcTakes = (ctx.db.prepare('SELECT COUNT(*) AS n FROM media WHERE shot_id = ?').get(sid) as { n: number }).n;
    const { takeToNewShot } = await import('../src/workflow/take-to-shot.js');
    const r = takeToNewShot(ctx, media[0].id);
    const after = listShots(ctx.db, sbId);
    expect(after.length).toBe(before.length + 1);
    expect(after.map((s) => s.number)).toEqual(after.map((_, i) => i + 1));
    expect(r.shot.number).toBe(3);
    expect(after[1].id).toBe(sid);
    expect(after[2].id).toBe(r.shot.id);
    expect(r.shot.action).toBe('שוט אמצעי');
    expect(r.shot.sceneIndex).toBe(1);
    expect(r.shot.narration).toBe('');
    expect(r.shot.durationSec).toBe(2);
    expect(r.shot.approval).toBe('approved');
    // הקריינות נשארת בשוט המקורי, והסטורי בורד לא נפתח מחדש
    expect(after[1].narration).toBe('הקריינות של השוט');
    expect(getStoryboard(ctx.db, sbId)!.status).toBe('approved');
    // הטייק הועתק לקובץ נפרד, כטייק v1 של השוט החדש; המקורי נשאר במקומו
    const copy = ctx.db.prepare('SELECT * FROM media WHERE shot_id = ?').all(r.shot.id) as { id: string; kind: string; version: number; status: string; asset_id: string; model: string; note: string }[];
    expect(copy).toHaveLength(1);
    expect(copy[0]).toMatchObject({ kind: 'frame', version: 1, status: 'ready', model: 'Nano Banana Pro' });
    expect(copy[0].asset_id).not.toBe(media[0].assetId);
    expect(copy[0].note).toContain(`v${media[0].version}`);
    const asset = ctx.db.prepare('SELECT stored_path FROM assets WHERE id = ?').get(copy[0].asset_id) as { stored_path: string };
    expect(fs.existsSync(asset.stored_path)).toBe(true);
    expect(r.shot.previewAssetId).toBe(copy[0].asset_id);
    expect((ctx.db.prepare('SELECT COUNT(*) AS n FROM media WHERE shot_id = ?').get(sid) as { n: number }).n).toBe(srcTakes);
  });

  it('הנפשה: הקליפ ותמונת השוט המקורי עוברים לשוט החדש', async () => {
    const { ctx, p, sid, prod, sampleMedia } = await setup();
    const clip = prod.addExternalMedia(ctx, p.id, { kind: 'clip', shotId: sid, data: sampleMedia().mp4 ?? Buffer.alloc(16), mime: 'video/mp4', filename: 'c.mp4', model: 'Kling 3.0' });
    const { takeToNewShot } = await import('../src/workflow/take-to-shot.js');
    const r = takeToNewShot(ctx, clip.id);
    const kinds = (ctx.db.prepare('SELECT kind FROM media WHERE shot_id = ? ORDER BY kind').all(r.shot.id) as { kind: string }[]).map((x) => x.kind);
    expect(kinds).toEqual(['clip', 'frame']);
    expect(r.shot.previewAssetId).toBeTruthy();
  });

  it('מסרב לטייק שאינו תמונה או הנפשה', async () => {
    const { ctx } = await setup();
    const { takeToNewShot } = await import('../src/workflow/take-to-shot.js');
    expect(() => takeToNewShot(ctx, 'nope')).toThrow();
  });
});
