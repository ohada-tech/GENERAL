import { describe, expect, it } from 'vitest';

async function setup(autoStoryboard: boolean) {
  const { listScripts } = await import('../src/db/repo.js');
  const { drain } = await import('../src/jobs/worker.js');
  const cmd = await import('../src/workflow/commands.js');
  const { makeCtx, projectWithBrief } = await import('./helpers.js');
  const ctx = makeCtx();
  const p = projectWithBrief(ctx);
  const settings = JSON.parse((ctx.db.prepare('SELECT settings FROM projects WHERE id = ?').get(p.id) as { settings: string }).settings || '{}');
  ctx.db.prepare('UPDATE projects SET settings = ? WHERE id = ?').run(JSON.stringify({ ...settings, autoGenerateStoryboard: autoStoryboard }), p.id);
  cmd.completeBrief(ctx, p.id);
  await drain(ctx);
  const v = listScripts(ctx.db, p.id)[0];
  return { ctx, p, v, cmd, drain, listScripts };
}

type TestDb = { db: { prepare: (q: string) => { get: (id: string) => unknown } } };
const storyboards = (ctx: TestDb, pid: string) =>
  (ctx.db.prepare('SELECT COUNT(*) AS n FROM storyboards WHERE project_id = ?').get(pid) as { n: number }).n;

describe('אישור מהיר: תסריט מאושר ← סטורי בורד', () => {
  for (const auto of [true, false]) {
    it(`טיוטה ← מאושרת פנימית + לקוח + סטורי בורד אחד (יצירה אוטומטית ${auto ? 'פעילה' : 'כבויה'})`, async () => {
      const { ctx, p, v, cmd, drain, listScripts } = await setup(auto);
      expect(v.status).toBe('draft');
      const r = cmd.approveScriptToStoryboard(ctx, v.id);
      expect(r.script.status).toBe('client_approved');
      expect(['started', 'queued']).toContain(r.storyboard);
      await drain(ctx);
      expect(listScripts(ctx.db, p.id)[0].status).toBe('client_approved');
      expect(storyboards(ctx, p.id)).toBe(1);
      // לחיצה שנייה: לא נוצר סטורי בורד נוסף
      const again = cmd.approveScriptToStoryboard(ctx, v.id);
      expect(again.storyboard).toBe('exists');
      await drain(ctx);
      expect(storyboards(ctx, p.id)).toBe(1);
    });
  }

  it('מי אישר מטעם הלקוח: שם הלקוח של הפרויקט', async () => {
    const { ctx, p, v, cmd } = await setup(false);
    cmd.approveScriptToStoryboard(ctx, v.id);
    const who = (ctx.db.prepare("SELECT by FROM approvals WHERE subject_id = ? AND kind = 'client'").get(v.id) as { by: string }).by;
    expect(who).toContain(p.clientName || 'הלקוח');
  });
});
