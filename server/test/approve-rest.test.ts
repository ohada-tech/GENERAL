import { describe, expect, it } from 'vitest';
import { currentStoryboard, getMedia, listScripts, listShots } from '../src/db/repo.js';
import { drain } from '../src/jobs/worker.js';
import { approveRest, restToApprove } from '../src/services/approve-rest.js';
import * as cmd from '../src/workflow/commands.js';
import * as prod from '../src/workflow/production.js';
import { makeCtx, projectWithBrief, sampleMedia } from './helpers.js';

type T = ReturnType<typeof makeCtx>;
const frame = (ctx: T, pid: string, shotId: string) => prod.addExternalMedia(ctx, pid, { kind: 'frame', shotId, data: sampleMedia().png, mime: 'image/png', filename: 'f.png', source: 'higgsfield-unlimited' });

async function board(n: number) {
  const ctx = makeCtx();
  const p = projectWithBrief(ctx);
  cmd.updateProject(ctx, p.id, { settings: { generator: 'higgsfield', hfRoute: 'unlimited' } as never });
  cmd.completeBrief(ctx, p.id);
  await drain(ctx);
  const v = listScripts(ctx.db, p.id)[0];
  cmd.approveScriptInternal(ctx, v.id);
  cmd.recordClientApproval(ctx, v.id, { approvedBy: 'לקוח' });
  await drain(ctx);
  const sbId = currentStoryboard(ctx.db, p.id)!.id;
  while (listShots(ctx.db, sbId).length < n) cmd.addShot(ctx, p.id, {});
  cmd.approveAllShots(ctx, p.id);
  cmd.approveStoryboard(ctx, p.id);
  ctx.advance(5);
  return { ctx, pid: p.id, shots: listShots(ctx.db, sbId) };
}
const status = (ctx: T, id: string) => getMedia(ctx.db, id)!.status;

describe('אשר את כל השאר', () => {
  it('מאשר רק תמונות בלי הערה, ומשאיר לבדיקה הערה פתוחה, פסילת QA ותמונה שנוצרה אחרי תיקון', async () => {
    const { ctx, pid, shots } = await board(4);
    const [clean, noted, failed] = shots.map((s) => frame(ctx, pid, s.id));
    prod.setMediaQa(ctx, failed.id, { verdict: 'fail', note: 'שש אצבעות' });
    ctx.advance(5);
    cmd.reopenStoryboard(ctx, pid);
    cmd.requestShotFix(ctx, shots[1].id, 'להזיז את הכוס', { apply: false });
    cmd.requestShotFix(ctx, shots[3].id, 'יותר אור', { apply: false });
    ctx.advance(5);
    // התיקון נסגר ונוצרה תמונה חדשה: אוהד עוד לא ראה אותה
    cmd.setShotApproval(ctx, shots[3].id, 'approved');
    cmd.setShotApproval(ctx, shots[1].id, 'approved');
    cmd.approveStoryboard(ctx, pid);
    const fixed = frame(ctx, pid, shots[3].id);
    cmd.reopenStoryboard(ctx, pid);
    cmd.setShotApproval(ctx, shots[1].id, 'needs_revision', 'להזיז את הכוס');

    const rest = restToApprove(ctx, pid);
    expect(rest.ids).toContain(clean.id);
    for (const m of [noted, failed, fixed]) expect(rest.ids).not.toContain(m.id);
    expect(rest.left).toBe(3);

    expect(approveRest(ctx, pid)).toEqual({ approved: rest.ids.length, left: 3 });
    expect(status(ctx, clean.id)).toBe('approved');
    for (const m of [noted, failed, fixed]) expect(status(ctx, m.id)).toBe('ready');
    expect(() => approveRest(ctx, pid)).toThrow();
  });

  it('תמונה שצורפה לשוט עצמו: השוט מאושר; שוט בלי תמונה ושוט עם הערה נשארים', async () => {
    const { ctx, pid, shots } = await board(3);
    const asset = frame(ctx, pid, shots[0].id).assetId!;
    ctx.db.prepare('DELETE FROM media WHERE project_id = ?').run(pid);
    cmd.reopenStoryboard(ctx, pid);
    for (const s of shots.slice(0, 2)) cmd.updateShot(ctx, s.id, { previewAssetId: asset });
    ctx.db.prepare("UPDATE shots SET approval = 'pending' WHERE project_id = ?").run(pid);
    cmd.setShotApproval(ctx, shots[1].id, 'needs_revision', 'יותר אור');
    expect(restToApprove(ctx, pid)).toEqual({ shots: [shots[0].id], ids: [], left: 1 });
    approveRest(ctx, pid);
    const after = listShots(ctx.db, currentStoryboard(ctx.db, pid)!.id);
    expect(after.slice(0, 3).map((s) => s.approval)).toEqual(['approved', 'needs_revision', 'pending']);
  });
});
