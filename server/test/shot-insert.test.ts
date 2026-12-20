import { describe, expect, it } from 'vitest';
import { currentStoryboard, listScripts, listShots } from '../src/db/repo.js';
import { drain } from '../src/jobs/worker.js';
import * as cmd from '../src/workflow/commands.js';
import { makeCtx, projectWithBrief } from './helpers.js';

async function storyboard() {
  const ctx = makeCtx();
  const p = projectWithBrief(ctx);
  cmd.completeBrief(ctx, p.id);
  await drain(ctx);
  const v = listScripts(ctx.db, p.id)[0];
  cmd.approveScriptInternal(ctx, v.id);
  cmd.recordClientApproval(ctx, v.id, { approvedBy: 'לקוח' });
  await drain(ctx);
  return { ctx, projectId: p.id };
}

describe('פלוס בין שוטים', () => {
  it('שוט חדש נכנס במקום שנבחר, עם הסצנה של השוט שלפניו, והמספור נשאר רציף', async () => {
    const { ctx, projectId } = await storyboard();
    const sbId = currentStoryboard(ctx.db, projectId)!.id;
    while (listShots(ctx.db, sbId).length < 3) cmd.addShot(ctx, projectId, {});
    const before = listShots(ctx.db, sbId);
    cmd.updateShot(ctx, before[1].id, { sceneIndex: 2 });
    const added = cmd.addShot(ctx, projectId, {}, 3);
    const after = listShots(ctx.db, sbId);
    expect(after.length).toBe(before.length + 1);
    expect(after[2].id).toBe(added.id);
    expect(after[2].sceneIndex).toBe(2);
    expect(after[3].id).toBe(before[2].id);
    expect(after.map((s) => s.number)).toEqual(after.map((_, i) => i + 1));
    const first = cmd.addShot(ctx, projectId, {}, 1);
    expect(listShots(ctx.db, sbId)[0].id).toBe(first.id);
  });

  it('בסטורי בורד מאושר הפלוס פותח אותו לעריכה ומוסיף את השוט', async () => {
    const { ctx, projectId } = await storyboard();
    const sb = currentStoryboard(ctx.db, projectId)!;
    cmd.approveAllShots(ctx, projectId);
    cmd.approveStoryboard(ctx, projectId, '');
    expect(currentStoryboard(ctx.db, projectId)!.status).toBe('approved');
    const n = listShots(ctx.db, sb.id).length;
    cmd.addShot(ctx, projectId, {}, 2);
    const now = currentStoryboard(ctx.db, projectId)!;
    expect(now.status).toBe('draft');
    expect(listShots(ctx.db, now.id).length).toBe(n + 1);
  });
});
