import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { currentStoryboard, getMedia, listScripts, listShots } from '../src/db/repo.js';
import { drain } from '../src/jobs/worker.js';
import * as cmd from '../src/workflow/commands.js';
import * as prod from '../src/workflow/production.js';
import { makeCtx, projectWithBrief, sampleMedia } from './helpers.js';

/** פרויקט בהיגספילד עם סטורי בורד מאושר וטייק תמונה שהועלה ידנית (ChatGPT) לשוט הראשון */
async function setup() {
  const ctx = makeCtx();
  const p = projectWithBrief(ctx);
  cmd.updateProject(ctx, p.id, { settings: { generator: 'higgsfield' } });
  cmd.completeBrief(ctx, p.id);
  await drain(ctx);
  const v = listScripts(ctx.db, p.id)[0];
  cmd.approveScriptInternal(ctx, v.id);
  cmd.recordClientApproval(ctx, v.id, { approvedBy: 'לקוח' });
  await drain(ctx);
  const shots = listShots(ctx.db, currentStoryboard(ctx.db, p.id)!.id);
  for (const s of shots) cmd.setShotApproval(ctx, s.id, 'approved');
  cmd.approveStoryboard(ctx, p.id);
  const sid = shots[0].id;
  const take = prod.addExternalMedia(ctx, p.id, { kind: 'frame', shotId: sid, data: sampleMedia().png, mime: 'image/png', filename: 'gpt.png', model: 'ChatGPT' });
  const app = await buildApp(ctx);
  const history = async (id = sid) => (await app.inject({ method: 'GET', url: `/api/shots/${id}/history` })).json();
  return { ctx, p, sid, take, app, history };
}

describe('היסטוריית תיקונים של שוט (GET /api/shots/:sid/history)', () => {
  it('תיקון על טייק שהועלה ידנית בפרויקט היגספילד: נשלח להרצה ברקע, ומופיע כ"רץ ברקע" ובהיסטוריה', async () => {
    const { ctx, sid, take, app, history } = await setup();
    const before = await history();
    expect(before.running).toEqual([]);
    expect(before.items.map((i: { kind: string }) => i.kind)).toEqual(['take']);

    const r = await app.inject({ method: 'POST', url: `/api/media/${take.id}/fix`, payload: { feedback: 'הירוקה כמו ב-v3' } });
    expect(r.statusCode).toBe(200);
    expect(getMedia(ctx.db, take.id)!.status).toBe('rejected');

    const after = await history();
    // יש הרצה אמיתית בתור — לא רק הערה שנשמרה
    expect(after.running).toHaveLength(1);
    expect(after.running[0].state).toBe('queued');
    expect(after.running[0].text).toContain('Higgsfield');
    const kinds = after.items.map((i: { kind: string }) => i.kind);
    expect(kinds).toContain('redo');
    expect(kinds).toContain('run');
    const note = after.items.find((i: { kind: string }) => i.kind === 'redo');
    expect(note.text).toBe('תמונה: הירוקה כמו ב-v3');
  });

  it('הערה על השוט בסטורי בורד נכנסת להיסטוריה, ו-Claude שמתקן אותה מוצג כרץ ברקע', async () => {
    const { ctx, p, sid, history } = await setup();
    cmd.reopenStoryboard(ctx, p.id);
    expect(currentStoryboard(ctx.db, p.id)!.status).toBe('draft');
    cmd.requestShotFix(ctx, sid, 'מצלמה נמוכה יותר');
    const h = await history();
    expect(h.items[0]).toMatchObject({ kind: 'note', text: 'מצלמה נמוכה יותר' });
    expect(h.running.some((r: { text: string }) => r.text.includes('Claude מתקן'))).toBe(true);
  });

  it('התיקון של Claude נכשל (למשל Claude מנותק): מוצג עם הסיבה ו"הרץ שוב", ונעלם כשמריצים שוב או כשהשוט אושר', async () => {
    const { ctx, p, sid, app, history } = await setup();
    cmd.reopenStoryboard(ctx, p.id);
    cmd.requestShotFix(ctx, sid, 'מצלמה נמוכה יותר');
    const jid = (ctx.db.prepare("SELECT id FROM jobs WHERE type = 'shot.revise' AND json_extract(payload, '$.shotId') = ?").get(sid) as { id: string }).id;
    const fail = () => ctx.db.prepare("UPDATE jobs SET status = 'failed', last_error = 'Claude מנותק' WHERE type = 'shot.revise'").run();
    fail();
    const h = await history();
    expect(h.stuck).toMatchObject({ jobId: jid, taskId: null });
    expect(h.stuck.reason).toContain('Claude מנותק');

    const r = await app.inject({ method: 'POST', url: `/api/jobs/${jid}/retry` });
    expect(r.statusCode).toBe(200);
    const again = await history();
    expect(again.stuck).toBeNull();
    expect(again.running).toHaveLength(1);

    fail();
    expect((await history()).stuck).not.toBeNull();
    cmd.setShotApproval(ctx, sid, 'approved');
    expect((await history()).stuck).toBeNull();
  });

  it('הרצה שנעצרה (היגספילד לא מחובר): מוצגת כ"התיקון לא רץ" עם הסיבה, ו"הרץ שוב" שולח משימה חדשה לאותו שוט', async () => {
    const { take, app, history } = await setup();
    await app.inject({ method: 'POST', url: `/api/media/${take.id}/fix`, payload: { feedback: 'החלוק לבן יותר' } });
    const next = await app.inject({ method: 'GET', url: '/api/agent/next?worker=test' });
    expect(next.statusCode).toBe(200);
    const tid = next.json().id as string;
    const result = 'היגספילד לא מחובר ב-Chrome הנפרד, ולכן לא נוצרה תמונה.\n\nפרטים נוספים\nRESULT_JSON: {"produced":0,"expected":1,"blockedBy":[{"code":"not_logged_in","detail":"היגספילד לא מחובר ב-Chrome הנפרד"}]}';
    await app.inject({ method: 'POST', url: `/api/agent/${tid}`, payload: { status: 'done', result, worker: 'test' } });

    const h = await history();
    expect(h.running).toEqual([]);
    expect(h.stuck).toMatchObject({ taskId: tid });
    expect(h.stuck.reason).toContain('היגספילד לא מחובר');
    expect(h.items.find((i: { kind: string }) => i.kind === 'run').state).toBe('blocked');

    const r = await app.inject({ method: 'POST', url: `/api/agent/${tid}/retry` });
    expect(r.statusCode).toBe(200);
    expect(r.json().id).not.toBe(tid);
    expect(r.json().status).toBe('queued');
    const after = await history();
    expect(after.stuck).toBeNull();
    expect(after.running).toHaveLength(1);
  });

  it('הרצה שנעצרה קופצת מיד כ"מחכה לך" עם מה צריך מאוהד, והרצה שהצליחה אחריה סוגרת את ההתראה', async () => {
    const { ctx, p, take, app } = await setup();
    const open = () =>
      ctx.db
        .prepare("SELECT title, body FROM notifications WHERE dedupe_key LIKE 'attention:%' AND read_at IS NULL AND project_id = ?")
        .all(p.id) as Array<{ title: string; body: string }>;
    await app.inject({ method: 'POST', url: `/api/media/${take.id}/fix`, payload: { feedback: 'החלוק לבן יותר' } });
    const tid = (await app.inject({ method: 'GET', url: '/api/agent/next?worker=test' })).json().id as string;
    const result = 'לא נוצרה תמונה.\nRESULT_JSON: {"produced":0,"expected":1,"blockedBy":[{"code":"not_logged_in","detail":"היגספילד לא מחובר ב-Chrome הנפרד"}]}';
    await app.inject({ method: 'POST', url: `/api/agent/${tid}`, payload: { status: 'done', result, worker: 'test' } });

    const alerts = open();
    expect(alerts).toHaveLength(1);
    expect(alerts[0].title).toContain('Claude ברקע מחכה לך');
    expect(alerts[0].body).toContain('היגספילד לא מחובר');
    expect(alerts[0].body).toContain('הרץ שוב');

    // הרץ שוב → הפעם עבר: ההתראה נסגרת לבד
    const again = (await app.inject({ method: 'POST', url: `/api/agent/${tid}/retry` })).json().id as string;
    expect((await app.inject({ method: 'GET', url: '/api/agent/next?worker=test' })).json().id).toBe(again);
    await app.inject({ method: 'POST', url: `/api/agent/${again}`, payload: { status: 'done', result: 'בוצע', worker: 'test' } });
    expect(open()).toHaveLength(0);
  });

  it('שוט שלא קיים — 404', async () => {
    const { app } = await setup();
    const r = await app.inject({ method: 'GET', url: '/api/shots/no-such-shot/history' });
    expect(r.statusCode).toBe(404);
  });
});
