import { describe, expect, it } from 'vitest';
import { currentStoryboard, getShot, listScripts, listShots, listStoryboards } from '../src/db/repo.js';
import { drain } from '../src/jobs/worker.js';
import * as cmd from '../src/workflow/commands.js';
import * as prod from '../src/workflow/production.js';
import { narrationSource } from '../src/workflow/voiceover.js';
import { makeCtx, projectWithBrief } from './helpers.js';

async function board(ctx: ReturnType<typeof makeCtx>) {
  const p = projectWithBrief(ctx);
  cmd.completeBrief(ctx, p.id);
  await drain(ctx);
  const v = listScripts(ctx.db, p.id)[0];
  cmd.approveScriptInternal(ctx, v.id);
  cmd.recordClientApproval(ctx, v.id, { approvedBy: 'לקוח' });
  await drain(ctx);
  // הקריינות של כל סצנה יושבת על השוט הראשון שלה, בדיוק כמו בתסריט
  const sb = currentStoryboard(ctx.db, p.id)!;
  const seen = new Set<number>();
  for (const s of listShots(ctx.db, sb.id)) {
    const narration = seen.has(s.sceneIndex) ? '' : (v.content.scenes[s.sceneIndex]?.narration ?? '');
    seen.add(s.sceneIndex);
    ctx.db.prepare("UPDATE shots SET fields = json_set(fields, '$.narration', ?) WHERE id = ?").run(narration, s.id);
  }
  return { p, sb, v, shots: listShots(ctx.db, sb.id) };
}

describe('עריכת קריינות על כרטיס השוט', () => {
  it('בסטורי בורד מאושר: הנוסח נשמר, האישור והתמונה נשארים, וההקלטה לפי הנוסח הערוך', async () => {
    const ctx = makeCtx();
    const { p, v, shots } = await board(ctx);
    cmd.approveStoryboard(ctx, p.id);
    const s = shots.find((x) => x.narration.trim())!;
    const before = narrationSource(ctx, p.id)!.text;
    const sig = prod.frameSignature(s);

    const r = cmd.setShotNarration(ctx, s.id, '  משפט חדש לגמרי.  ');
    expect(r.voice).toBe('board');
    expect(r.recorded).toBe(false);
    const after = getShot(ctx.db, s.id)!;
    expect(after.narration).toBe('משפט חדש לגמרי.');
    expect(after.approval).toBe('approved');
    expect(prod.frameSignature(after)).toBe(sig);
    expect(currentStoryboard(ctx.db, p.id)!.status).toBe('approved');
    expect(narrationSource(ctx, p.id)!.text).toBe(before.replace(s.narration.trim(), 'משפט חדש לגמרי.'));
    // התסריט עצמו לא נדרס
    expect(listScripts(ctx.db, p.id)[0].content).toEqual(v.content);

    // עריכה שנייה ומחיקת הטקסט ממשיכות לפי הסטורי בורד
    expect(cmd.setShotNarration(ctx, s.id, '').voice).toBe('board');
    expect(narrationSource(ctx, p.id)!.text).not.toContain('משפט חדש');
  });

  it('גרסה קודמת של הסטורי בורד: הטקסטים נערכים בה בלבד, והגרסה הפעילה וההקלטה לא משתנות', async () => {
    const { importStoryboard } = await import('../src/workflow/import.js');
    const ctx = makeCtx();
    const { p, sb, shots } = await board(ctx);
    cmd.approveStoryboard(ctx, p.id);
    importStoryboard(ctx, p.id, { shots: [{ action: 'x', narration: 'נוסח פעיל.' }, { action: 'y' }] });
    const active = currentStoryboard(ctx.db, p.id)!;
    expect(listStoryboards(ctx.db, p.id).find((x) => x.id === sb.id)!.status).toBe('superseded');
    const before = narrationSource(ctx, p.id)?.text;
    const activeShots = JSON.stringify(listShots(ctx.db, active.id));

    expect(cmd.setShotNarration(ctx, shots[0].id, 'נוסח בגרסה הישנה.').voice).toBe('old');
    cmd.updateShot(ctx, shots[0].id, { action: 'פעולה חדשה' });
    expect(getShot(ctx.db, shots[0].id)!).toMatchObject({ narration: 'נוסח בגרסה הישנה.', action: 'פעולה חדשה', approval: 'approved' });

    expect(narrationSource(ctx, p.id)?.text).toBe(before);
    expect(JSON.stringify(listShots(ctx.db, active.id))).toBe(activeShots);
    expect(currentStoryboard(ctx.db, p.id)!).toEqual(active);
    // תמונה, סדר ומחיקה נשארים נעולים בגרסה קודמת
    expect(() => cmd.updateShot(ctx, shots[0].id, { previewAssetId: null })).toThrow('רק טקסטים');
    expect(() => cmd.deleteShot(ctx, shots[0].id)).toThrow('ישנה');
  });

  it('עריכה מחלון השוט (PATCH) מגיעה גם היא להקלטה', async () => {
    const ctx = makeCtx();
    const { p, shots } = await board(ctx);
    const s = shots.find((x) => x.narration.trim())!;
    cmd.updateShot(ctx, s.id, { narration: 'נוסח מהחלון.' });
    expect(narrationSource(ctx, p.id)!.text).toContain('נוסח מהחלון.');
  });

  it('קריינות חלקית בשוטים: ההקלטה נשארת לפי התסריט ולא מאבדת משפטים', async () => {
    const ctx = makeCtx();
    const { p, shots } = await board(ctx);
    const said = shots.filter((x) => x.narration.trim());
    ctx.db.prepare("UPDATE shots SET fields = json_set(fields, '$.narration', '') WHERE id = ?").run(said[1].id);
    const before = narrationSource(ctx, p.id)!.text;
    expect(cmd.setShotNarration(ctx, said[0].id, 'משהו אחר').voice).toBe('script');
    expect(narrationSource(ctx, p.id)!.text).toBe(before);
  });

  it('שוט מוסתר לא נערך, גם לא בגרסה קודמת', async () => {
    const ctx = makeCtx();
    const { sb, shots } = await board(ctx);
    cmd.setShotHidden(ctx, shots[0].id, true);
    expect(() => cmd.setShotNarration(ctx, shots[0].id, 'x')).toThrow();
    ctx.db.prepare("UPDATE storyboards SET status = 'superseded' WHERE id = ?").run(sb.id);
    expect(() => cmd.setShotNarration(ctx, shots[0].id, 'x')).toThrow();
    expect(() => cmd.updateShot(ctx, shots[0].id, { action: 'x' })).toThrow('מוסתר');
  });
});
