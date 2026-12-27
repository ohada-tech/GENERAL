import { describe, expect, it } from 'vitest';
import { currentStoryboard, getShot, listAllShots, listScripts, listShots } from '../src/db/repo.js';
import { drain } from '../src/jobs/worker.js';
import * as cmd from '../src/workflow/commands.js';
import { productionOverview } from '../src/workflow/production.js';
import { projectState } from '../src/services/views.js';
import { makeCtx, projectWithBrief } from './helpers.js';

async function board() {
  const ctx = makeCtx();
  const p = projectWithBrief(ctx);
  cmd.completeBrief(ctx, p.id);
  await drain(ctx);
  const v = listScripts(ctx.db, p.id)[0];
  cmd.approveScriptInternal(ctx, v.id);
  cmd.recordClientApproval(ctx, v.id, { approvedBy: 'לקוח' });
  await drain(ctx);
  const sbId = currentStoryboard(ctx.db, p.id)!.id;
  while (listShots(ctx.db, sbId).length < 4) cmd.addShot(ctx, p.id, { action: 'שוט' });
  return { ctx, p, sbId };
}
const nums = (l: Array<{ number: number }>) => l.map((s) => s.number);

describe('הסתרת שוט', () => {
  it('יוצא מהרשימה, נשמר עם המספר, וחוזר למקום שלו', async () => {
    const { ctx, sbId } = await board();
    const before = listShots(ctx.db, sbId);
    cmd.setShotHidden(ctx, before[1].id, true);
    expect(listShots(ctx.db, sbId).map((s) => s.id)).toEqual(before.filter((_, i) => i !== 1).map((s) => s.id));
    expect(getShot(ctx.db, before[1].id)).toMatchObject({ hidden: true, number: 2, narration: before[1].narration, updatedAt: before[1].updatedAt });
    cmd.setShotHidden(ctx, before[1].id, false);
    expect(listShots(ctx.db, sbId)).toEqual(before);
  });

  it('הוספה, הזזה ומחיקה לא שוברות את המספור כשיש שוט מוסתר', async () => {
    const { ctx, p, sbId } = await board();
    const s = listShots(ctx.db, sbId);
    cmd.setShotHidden(ctx, s[1].id, true);
    // הזזה מדלגת מעל המוסתר
    cmd.moveShot(ctx, s[2].id, 'up');
    expect(listShots(ctx.db, sbId).slice(0, 2).map((x) => x.id)).toEqual([s[2].id, s[0].id]);
    cmd.addShot(ctx, p.id, {}, 2);
    cmd.addShot(ctx, p.id, {});
    cmd.updateShot(ctx, s[3].id, { narration: 'משפט שלא הולך לאיבוד' });
    cmd.deleteShot(ctx, s[3].id);
    const all = listAllShots(ctx.db, sbId);
    expect(nums(all)).toEqual(all.map((_, i) => i + 1));
    expect(listShots(ctx.db, sbId).some((x) => x.narration.includes('משפט שלא הולך לאיבוד'))).toBe(true);
  });

  it('שוט מוסתר עם הערה פתוחה לא חוסם אישור, ולא נכנס להפקה', async () => {
    const { ctx, p, sbId } = await board();
    const s = listShots(ctx.db, sbId);
    cmd.requestShotFix(ctx, s[1].id, 'לתקן', { apply: false });
    expect(() => cmd.approveStoryboard(ctx, p.id)).toThrow();
    cmd.setShotHidden(ctx, s[1].id, true);
    cmd.approveStoryboard(ctx, p.id);
    const images = productionOverview(ctx, p.id).stages.find((x) => x.stage === 'images')!;
    expect(images.items).toHaveLength(s.length - 1);
    expect(projectState(ctx, p).stages.find((x) => x.key === 'storyboard')!.status).toBe('completed');
    // שוט עם הערה פתוחה חוזר — הסטורי בורד נפתח לעריכה ולא נשאר "מאושר" בטעות
    cmd.setShotHidden(ctx, s[1].id, false);
    expect(currentStoryboard(ctx.db, p.id)!.status).toBe('draft');
  });

  it('בסטורי בורד מאושר: הסתרה והחזרה של שוט מאושר לא פותחות אותו', async () => {
    const { ctx, p, sbId } = await board();
    cmd.approveStoryboard(ctx, p.id);
    const id = listShots(ctx.db, sbId)[0].id;
    cmd.setShotHidden(ctx, id, true);
    cmd.setShotHidden(ctx, id, false);
    expect(currentStoryboard(ctx.db, p.id)!.status).toBe('approved');
  });

  it('אי אפשר להסתיר את השוט האחרון', async () => {
    const { ctx, sbId } = await board();
    const [first, ...rest] = listShots(ctx.db, sbId);
    rest.forEach((s) => cmd.setShotHidden(ctx, s.id, true));
    expect(() => cmd.setShotHidden(ctx, first.id, true)).toThrow('השוט האחרון');
  });
});
