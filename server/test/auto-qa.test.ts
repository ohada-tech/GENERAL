import { describe, expect, it } from 'vitest';
import { currentStoryboard, listScripts, listShots } from '../src/db/repo.js';
import { drain } from '../src/jobs/worker.js';
import * as agent from '../src/services/agent-tasks.js';
import { autoQaSweep, qaRunning } from '../src/services/auto-qa.js';
import * as cmd from '../src/workflow/commands.js';
import * as prod from '../src/workflow/production.js';
import { makeCtx, projectWithBrief, sampleMedia } from './helpers.js';

type T = ReturnType<typeof makeCtx>;

async function ready(ctx: T) {
  const p = projectWithBrief(ctx);
  cmd.updateProject(ctx, p.id, { settings: { generator: 'higgsfield', hfRoute: 'unlimited' } as never });
  cmd.completeBrief(ctx, p.id);
  await drain(ctx);
  const v = listScripts(ctx.db, p.id)[0];
  cmd.approveScriptInternal(ctx, v.id);
  cmd.recordClientApproval(ctx, v.id, { approvedBy: 'לקוח' });
  await drain(ctx);
  for (const s of listShots(ctx.db, currentStoryboard(ctx.db, p.id)!.id)) cmd.setShotApproval(ctx, s.id, 'approved');
  cmd.approveStoryboard(ctx, p.id);
  return { pid: p.id, shots: listShots(ctx.db, currentStoryboard(ctx.db, p.id)!.id) };
}
const frame = (ctx: T, pid: string, shotId: string) => prod.addExternalMedia(ctx, pid, { kind: 'frame', shotId, data: sampleMedia().png, mime: 'image/png', filename: 'f.png', source: 'higgsfield-unlimited' });
/** העובד חי: כל פנייה שלו היא דופק */
const poll = (ctx: T) => agent.nextTask(ctx, 'pc');

describe('QA אוטומטי', () => {
  it('רק טייקים חדשים, אחרי שהסבב נרגע, פעם אחת, ובלי לאשר או לדחות', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    const old = frame(ctx, pid, shots[0].id);
    ctx.advance(60);
    expect(autoQaSweep(ctx)).toBe(0); // הקריאה הראשונה רק קובעת ממתי
    ctx.advance(60);
    const m = frame(ctx, pid, shots[1].id);
    poll(ctx);
    expect(autoQaSweep(ctx)).toBe(0); // עוד לא עברו 2 דקות
    ctx.advance(180);
    expect(autoQaSweep(ctx)).toBe(1);
    expect(qaRunning(ctx, pid)).toEqual([m.id]);
    expect(qaRunning(ctx, pid)).not.toContain(old.id);
    const t = poll(ctx)!;
    expect(t).toMatchObject({ kind: 'qa', stage: 'images', requestedBy: agent.AUTO_QA_BY });
    prod.setMediaQa(ctx, m.id, { verdict: 'fail', note: 'שש אצבעות' });
    agent.reportTask(ctx, t.id, { status: 'done', result: 'נבדק', worker: 'pc' });
    ctx.advance(300);
    poll(ctx);
    expect(autoQaSweep(ctx)).toBe(0);
    expect(prod.latestMedia(ctx, pid).latest.get(`frame:${shots[1].id}`)).toMatchObject({ id: m.id, status: 'ready' });
  });

  it('משימה אמיתית מפנה את הבדיקה, והטייק נבדק אחר כך', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    autoQaSweep(ctx);
    ctx.advance(10);
    frame(ctx, pid, shots[0].id);
    ctx.advance(180);
    poll(ctx);
    expect(autoQaSweep(ctx)).toBe(1);
    const auto = poll(ctx)!;
    const fix = agent.requestAgentTask(ctx, pid, { kind: 'hf_unlimited', stage: 'images', shotIds: [shots[1].id] });
    expect(agent.getTask(ctx, auto.id).status).toBe('cancelled');
    const next = poll(ctx)!;
    expect(next.id).toBe(fix.id);
    expect(autoQaSweep(ctx)).toBe(0); // לא נכנסת לתור מאחורי משימה
    agent.reportTask(ctx, next.id, { status: 'done', result: 'ok', worker: 'pc' });
    expect(autoQaSweep(ctx)).toBe(1);
  });

  it('כבוי בהגדרות, עובד כבוי או כישלון אחרון = לא שולח', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    autoQaSweep(ctx);
    ctx.advance(10);
    frame(ctx, pid, shots[0].id);
    ctx.advance(180);
    expect(autoQaSweep(ctx)).toBe(0); // אף עובד לא פנה
    poll(ctx);
    cmd.updateProject(ctx, pid, { settings: { autoQa: false } as never });
    expect(autoQaSweep(ctx)).toBe(0);
    cmd.updateProject(ctx, pid, { settings: { autoQa: true } as never });
    expect(autoQaSweep(ctx)).toBe(1);
    const t = poll(ctx)!;
    agent.reportTask(ctx, t.id, { status: 'failed', result: 'OAuth session expired', worker: 'pc' });
    ctx.advance(60);
    poll(ctx);
    expect(autoQaSweep(ctx)).toBe(0);
    ctx.advance(31 * 60);
    poll(ctx);
    expect(autoQaSweep(ctx)).toBe(1);
  });
});
