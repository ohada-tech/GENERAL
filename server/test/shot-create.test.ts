import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { currentStoryboard, getShot, listScripts, listShots } from '../src/db/repo.js';
import { drain } from '../src/jobs/worker.js';
import * as cmd from '../src/workflow/commands.js';
import * as prod from '../src/workflow/production.js';
import { makeCtx, projectWithBrief, sampleMedia } from './helpers.js';

async function storyboard(settings: Record<string, unknown> = {}) {
  const ctx = makeCtx();
  const p = projectWithBrief(ctx);
  cmd.updateProject(ctx, p.id, { settings: { generator: 'higgsfield', ...settings } });
  cmd.completeBrief(ctx, p.id);
  await drain(ctx);
  const v = listScripts(ctx.db, p.id)[0];
  cmd.approveScriptInternal(ctx, v.id);
  cmd.recordClientApproval(ctx, v.id, { approvedBy: 'לקוח' });
  await drain(ctx);
  const seen: Array<{ sys: string; user: string }> = [];
  (ctx.providers.text.claude as any).json = async (_n: string, _s: object, sys: string, user: string) => {
    seen.push({ sys, user });
    const cur = JSON.parse(user.split('— CURRENT (JSON):\n')[1].split('\n\nDIRECTOR')[0]);
    return { data: { shot: { ...cur, narration: 'קריינות שלא ביקשו', action: 'יד מניחה קלף', imagePrompt: 'hand placing a card' }, changed: ['יד וקלף'] }, model: 'claude-test' };
  };
  return { ctx, id: p.id, seen };
}
const tasks = (ctx: ReturnType<typeof makeCtx>, id: string) =>
  ctx.db.prepare("SELECT title, prompt, preview, shot_ids FROM agent_tasks WHERE project_id = ? AND kind = 'hf_unlimited'").all(id) as Array<{ title: string; prompt: string; preview: number; shot_ids: string }>;
const count = (ctx: ReturnType<typeof makeCtx>, sql: string, ...a: string[]) => (ctx.db.prepare(sql).get(...a) as { n: number }).n;

describe('שוט חדש מבקשה (שוט ריק שנוסף ב-+)', () => {
  it('הבקשה כותבת שוט חדש ושולחת לו תמונה באנלימיטד — לא נרשמת כתיקון ולא מאושרת לבד', async () => {
    const { ctx, id, seen } = await storyboard();
    const s = cmd.addShot(ctx, id, {}, 2);
    const lessons = count(ctx, "SELECT COUNT(*) AS n FROM events WHERE project_id = ? AND type = 'shot.revision_requested'", id);
    const app = await buildApp(ctx);
    const r = await app.inject({ method: 'POST', url: `/api/shots/${s.id}/request-revision`, payload: { note: 'יד מניחה קלף על השולחן' } });
    expect(r.statusCode).toBe(200);
    expect(r.json().approval).toBe('pending');
    await drain(ctx);
    const after = getShot(ctx.db, s.id)!;
    expect(after).toMatchObject({ action: 'יד מניחה קלף', imagePrompt: 'hand placing a card', narration: '', approval: 'pending', revisionNote: '', durationSec: 3 });
    expect(seen[0].sys).toContain('write ONE new shot');
    expect(seen[0].sys).not.toContain('SURGICAL EDIT');
    expect(seen[0].user).toContain('יד מניחה קלף על השולחן');
    const t = tasks(ctx, id);
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ title: 'היגספילד אנלימיטד · שוט חדש', preview: 1 });
    expect(t[0].prompt).toContain('NEW SHOTS (ids): ' + s.id);
    expect(t[0].prompt).toContain('UNLIMITED ONLY');
    expect(t[0].prompt).not.toContain('this is an EDIT');
    expect(count(ctx, "SELECT COUNT(*) AS n FROM events WHERE project_id = ? AND type = 'shot.revision_requested'", id)).toBe(lessons);
  });

  it('בסטורי בורד שנפתח אחרי אישור ובמסלול קרדיטים: טייק הפקה, ועדיין רק באנלימיטד', async () => {
    const { ctx, id } = await storyboard({ hfRoute: 'credits' });
    cmd.approveAllShots(ctx, id);
    cmd.approveStoryboard(ctx, id);
    const s = cmd.addShot(ctx, id, {}, 1);
    cmd.requestShotFix(ctx, s.id, 'שוט פתיחה רחב', { autoImage: true });
    await drain(ctx);
    expect(tasks(ctx, id)).toMatchObject([{ preview: 0, shot_ids: JSON.stringify([s.id]) }]);
    expect(count(ctx, 'SELECT COUNT(*) AS n FROM hf_runs WHERE project_id = ?', id)).toBe(0);
  });

  it('שוט שכבר כתוב, או שיש לו תמונה, ממשיך כתיקון רגיל', async () => {
    const { ctx, id, seen } = await storyboard();
    const first = listShots(ctx.db, currentStoryboard(ctx.db, id)!.id)[0];
    cmd.requestShotFix(ctx, first.id, 'זווית נמוכה', { autoImage: true });
    expect(getShot(ctx.db, first.id)!.approval).toBe('needs_revision');
    cmd.approveAllShots(ctx, id);
    cmd.approveStoryboard(ctx, id);
    const s = cmd.addShot(ctx, id, {}, 1);
    prod.addExternalMedia(ctx, id, { kind: 'frame', shotId: s.id, data: sampleMedia().png, mime: 'image/png', filename: 'f.png', source: 'manual' });
    cmd.requestShotFix(ctx, s.id, 'להחשיך', { autoImage: true });
    expect(getShot(ctx.db, s.id)!.approval).toBe('needs_revision');
    await drain(ctx);
    const shotCalls = seen.filter((x) => x.sys.includes('TASK NOW'));
    expect(shotCalls.map((x) => x.sys.includes('SURGICAL EDIT'))).toEqual([true, true]);
  });

  it('מה שאוהד כתב בשוט בזמן היצירה לא נדרס, ובקשה ריקה נדחית', async () => {
    const { ctx, id } = await storyboard();
    const s = cmd.addShot(ctx, id, {}, 1);
    expect(() => cmd.requestShotFix(ctx, s.id, '  ')).toThrow('כתוב איזה שוט ליצור');
    cmd.requestShotFix(ctx, s.id, 'משהו', { autoImage: true });
    cmd.updateShot(ctx, s.id, { action: 'כתבתי לבד' });
    await drain(ctx);
    expect(getShot(ctx.db, s.id)!).toMatchObject({ action: 'כתבתי לבד', imagePrompt: '' });
    expect(tasks(ctx, id)).toHaveLength(0);
  });
});
