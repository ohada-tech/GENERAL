import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { currentStoryboard, getShot, listMedia, listScripts, listShots } from '../src/db/repo.js';
import { drain } from '../src/jobs/worker.js';
import * as cmd from '../src/workflow/commands.js';
import * as prod from '../src/workflow/production.js';
import { nextHfRun } from '../src/services/hf-runs.js';
import { retryDeferredShotImages } from '../src/services/actions.js';
import { makeCtx, projectWithBrief, sampleMedia } from './helpers.js';

/** Claude מזויף: מחזיר את השוט עם פרומפט תמונה חדש */
function withClaude(ctx: ReturnType<typeof makeCtx>) {
  (ctx.providers.text.claude as any).json = async (_n: string, _s: object, _sys: string, user: string) => {
    const cur = JSON.parse(user.split('— CURRENT (JSON):\n')[1].split('\n\nDIRECTOR')[0]);
    return { data: { shot: { ...cur, imagePrompt: `fixed: ${cur.imagePrompt}` }, changed: ['פרומפט חדש'] }, model: 'claude-test' };
  };
}

/** פרויקט היגספילד עם תמונה לכל שוט, והסטורי בורד נפתח מחדש לעריכה */
async function editingWithImages(ctx: ReturnType<typeof makeCtx>) {
  const p = projectWithBrief(ctx);
  cmd.updateProject(ctx, p.id, { settings: { generator: 'higgsfield' } });
  cmd.completeBrief(ctx, p.id);
  await drain(ctx);
  const v = listScripts(ctx.db, p.id)[0];
  cmd.approveScriptInternal(ctx, v.id);
  cmd.recordClientApproval(ctx, v.id, { approvedBy: 'לקוח' });
  await drain(ctx);
  cmd.approveStoryboard(ctx, p.id);
  const shots = listShots(ctx.db, currentStoryboard(ctx.db, p.id)!.id);
  const png = sampleMedia().png;
  for (const s of shots) prod.addExternalMedia(ctx, p.id, { kind: 'frame', shotId: s.id, data: png, mime: 'image/png', filename: 'f.png', source: 'higgsfield-unlimited' });
  cmd.reopenStoryboard(ctx, p.id);
  return { p, shots };
}

const agentTasks = (ctx: ReturnType<typeof makeCtx>, projectId: string) =>
  ctx.db.prepare("SELECT title, prompt FROM agent_tasks WHERE project_id = ? AND kind = 'hf_unlimited'").all(projectId) as Array<{ title: string; prompt: string }>;

describe('✨ תקן וייצר מחדש', () => {
  it('הערות על שוטים → Claude מתקן, השוטים מאושרים, ותמונה חדשה נשלחת להיגספילד בהרצה אחת', async () => {
    const ctx = makeCtx();
    const { p, shots } = await editingWithImages(ctx);
    withClaude(ctx);
    cmd.requestShotFix(ctx, shots[0].id, 'זווית נמוכה', { apply: false });
    cmd.requestShotFix(ctx, shots[1].id, 'בלי חתימה', { apply: false });

    const app = await buildApp(ctx);
    const r = (await app.inject({ method: 'POST', url: `/api/projects/${p.id}/shots/fix-and-regenerate` })).json();
    expect(r.fixing).toBe(2);
    await drain(ctx);

    for (const s of [shots[0], shots[1]]) {
      const after = getShot(ctx.db, s.id)!;
      expect(after.approval).toBe('approved');
      expect(after.imagePrompt).toMatch(/^fixed:/);
    }
    // הטייק הישן סומן לתיקון, והשוטים מחכים לתמונה חדשה מהפרומפט המתוקן
    const waiting = prod.externalRequests(ctx, p.id).images as Array<{ shotId: string; prompt: string; feedback: string }>;
    expect(waiting.map((w) => w.shotId).sort()).toEqual([shots[0].id, shots[1].id].sort());
    expect(waiting.every((w) => w.prompt.startsWith('fixed:'))).toBe(true);
    // הרצה אחת לשני השוטים, לא אחת לכל שוט
    const tasks = agentTasks(ctx, p.id);
    expect(tasks).toHaveLength(1);
    expect(tasks[0].prompt).toContain(shots[0].id);
    expect(tasks[0].prompt).toContain(shots[1].id);
    // שאר השוטים לא נגעו
    expect(listMedia(ctx.db, p.id, 'frame').filter((m) => m.status === 'rejected')).toHaveLength(2);
  });

  it('שוט שכבר תוקן ומחכה לתמונה חדשה נשלח מיד, וסגירת העריכה לא דורשת לאשר כל שוט', async () => {
    const ctx = makeCtx();
    const { p, shots } = await editingWithImages(ctx);
    withClaude(ctx);
    cmd.requestShotFix(ctx, shots[2].id, 'בלובי של בניין');
    await drain(ctx);
    expect(getShot(ctx.db, shots[2].id)!.approval).toBe('pending');
    expect([...prod.outdatedFrameShots(ctx, p.id)]).toEqual([shots[2].id]);

    const r = cmd.fixAndRegenerate(ctx, p.id);
    expect(r).toMatchObject({ fixing: 0, regenerating: 1, dispatched: true });
    expect(getShot(ctx.db, shots[2].id)!.approval).toBe('approved');
    expect(agentTasks(ctx, p.id)).toHaveLength(1);
    expect(() => cmd.fixAndRegenerate(ctx, p.id)).toThrow(/כבר בעבודה/);

    // סגירת העריכה כששאר השוטים "ממתינים" — עוברת ומאשרת אותם
    cmd.approveStoryboard(ctx, p.id);
    expect(listShots(ctx.db, currentStoryboard(ctx.db, p.id)!.id).every((s) => s.approval === 'approved')).toBe(true);
  });

  it('סטורי בורד ראשון בלי תמונות — רק מתקן ומאשר, בלי ליצור כלום', async () => {
    const ctx = makeCtx();
    const p = projectWithBrief(ctx);
    cmd.completeBrief(ctx, p.id);
    await drain(ctx);
    const v = listScripts(ctx.db, p.id)[0];
    cmd.approveScriptInternal(ctx, v.id);
    cmd.recordClientApproval(ctx, v.id, { approvedBy: 'לקוח' });
    await drain(ctx);
    withClaude(ctx);
    const shots = listShots(ctx.db, currentStoryboard(ctx.db, p.id)!.id);
    cmd.requestShotFix(ctx, shots[0].id, 'כרטיס סיום', { apply: false });
    expect(cmd.fixAndRegenerate(ctx, p.id).fixing).toBe(1);
    await drain(ctx);
    expect(getShot(ctx.db, shots[0].id)!.approval).toBe('approved');
    expect(listMedia(ctx.db, p.id, 'frame')).toHaveLength(0);
    expect(ctx.kie.created).toHaveLength(0);
  });

  it('תמונה חדשה כבר בדרך: לחיצה חוזרת אומרת שזה בעבודה, ותיקון נוסף מצטרף לתור ולא נזרק', async () => {
    const ctx = makeCtx();
    const p = projectWithBrief(ctx);
    cmd.updateProject(ctx, p.id, { settings: { generator: 'higgsfield' } });
    cmd.completeBrief(ctx, p.id);
    await drain(ctx);
    const v = listScripts(ctx.db, p.id)[0];
    cmd.approveScriptInternal(ctx, v.id);
    cmd.recordClientApproval(ctx, v.id, { approvedBy: 'לקוח' });
    await drain(ctx);
    withClaude(ctx);
    const shots = listShots(ctx.db, currentStoryboard(ctx.db, p.id)!.id);
    for (const s of shots.slice(0, 3)) {
      const aid = `a-${s.id}`;
      ctx.db
        .prepare("INSERT INTO assets (id, project_id, filename, stored_path, mime, size, kind, created_at) VALUES (?, ?, 'x.jpg', '/x', 'image/jpeg', 1, 'shot_image', ?)")
        .run(aid, p.id, ctx.now().toISOString());
      cmd.updateShot(ctx, s.id, { previewAssetId: aid });
    }
    ctx.advance(60);
    cmd.requestShotFix(ctx, shots[0].id, 'עם הפנים לתור');
    await drain(ctx);
    expect(cmd.fixAndRegenerate(ctx, p.id).regenerating).toBe(1);

    // לחיצה שנייה: לא שולח שוב, ואומר במפורש שהתמונה בתור
    expect(() => cmd.fixAndRegenerate(ctx, p.id)).toThrow(/כבר בעבודה.*ממתינה בתור/);
    const app = await buildApp(ctx);
    let sb = (await app.inject({ method: 'GET', url: `/api/projects/${p.id}/storyboard` })).json();
    expect(sb.imageQueued).toEqual({ [shots[0].id]: 'queued' });

    // תיקון לשוט נוסף כשהמשימה עוד ממתינה → מצטרף לאותה משימה
    cmd.requestShotFix(ctx, shots[1].id, 'בלי חתימה');
    await drain(ctx);
    expect(cmd.fixAndRegenerate(ctx, p.id).regenerating).toBe(1);
    let tasks = agentTasks(ctx, p.id);
    expect(tasks).toHaveLength(1);
    expect(tasks[0].title).toContain('2 שוטים');
    expect(tasks[0].prompt).toContain(shots[1].id);

    // המשימה התחילה לרוץ במחשב → תיקון שלישי נכנס לתור אחריה, לא נעלם
    const { nextTask } = await import('../src/services/agent-tasks.js');
    expect(nextTask(ctx)).toBeTruthy();
    cmd.requestShotFix(ctx, shots[2].id, 'לילה');
    await drain(ctx);
    expect(cmd.fixAndRegenerate(ctx, p.id).regenerating).toBe(1);
    tasks = agentTasks(ctx, p.id);
    expect(tasks).toHaveLength(2);
    sb = (await app.inject({ method: 'GET', url: `/api/projects/${p.id}/storyboard` })).json();
    expect(sb.imageQueued).toEqual({ [shots[0].id]: 'running', [shots[1].id]: 'running', [shots[2].id]: 'queued' });
  });
  it('תמונה שהועלתה לשוט בטיוטה, ואז תיקון לפי הערה → התמונה מסומנת ישנה ו"תקן וייצר מחדש" שולח תמונת סטורי בורד חדשה', async () => {
    const ctx = makeCtx();
    const p = projectWithBrief(ctx);
    cmd.updateProject(ctx, p.id, { settings: { generator: 'higgsfield' } });
    cmd.completeBrief(ctx, p.id);
    await drain(ctx);
    const v = listScripts(ctx.db, p.id)[0];
    cmd.approveScriptInternal(ctx, v.id);
    cmd.recordClientApproval(ctx, v.id, { approvedBy: 'לקוח' });
    await drain(ctx);
    withClaude(ctx);
    const shots = listShots(ctx.db, currentStoryboard(ctx.db, p.id)!.id);
    const upload = (shotId: string) => {
      const aid = `a-${shotId}-${ctx.clock.t}`;
      ctx.db
        .prepare("INSERT INTO assets (id, project_id, filename, stored_path, mime, size, kind, created_at) VALUES (?, ?, 'x.jpg', '/x', 'image/jpeg', 1, 'shot_image', ?)")
        .run(aid, p.id, ctx.now().toISOString());
      cmd.updateShot(ctx, shotId, { previewAssetId: aid });
    };
    upload(shots[0].id);
    upload(shots[1].id);
    expect(prod.stalePreviewShots(ctx, p.id).size).toBe(0);
    // שמירה של הטופס בלי שינוי אמיתי — התמונה לא נחשבת ישנה
    ctx.advance(30);
    const s1 = getShot(ctx.db, shots[1].id)!;
    cmd.updateShot(ctx, shots[1].id, { action: s1.action, imagePrompt: s1.imagePrompt, narration: 'קריינות אחרת' });
    expect(prod.stalePreviewShots(ctx, p.id).size).toBe(0);

    ctx.advance(60);
    cmd.requestShotFix(ctx, shots[0].id, 'עם הפנים לתור');
    await drain(ctx);
    expect([...prod.stalePreviewShots(ctx, p.id)]).toEqual([shots[0].id]);
    const app = await buildApp(ctx);
    const sb = (await app.inject({ method: 'GET', url: `/api/projects/${p.id}/storyboard` })).json();
    expect(sb.previewOutdated).toEqual([shots[0].id]);

    const r = cmd.fixAndRegenerate(ctx, p.id);
    expect(r).toMatchObject({ fixing: 0, regenerating: 1, dispatched: true });
    const tasks = agentTasks(ctx, p.id);
    expect(tasks).toHaveLength(1);
    expect(tasks[0].title).toContain('סטורי בורד');
    expect(tasks[0].prompt).toContain(shots[0].id);
    expect(tasks[0].prompt).not.toContain(shots[1].id);
    expect(tasks[0].prompt).toContain('previewAssetId');
    expect(ctx.kie.created).toHaveLength(0);

    // Claude העלה תמונה חדשה לשוט — היא כבר לא ישנה
    ctx.advance(60);
    upload(shots[0].id);
    expect(prod.stalePreviewShots(ctx, p.id).size).toBe(0);

    // תמונה שנוצרה קודם, ואז השוט עודכן לפיה ורק אחר כך היא הוצמדה (כך עובדת עבודה מסשן) — לא "ישנה"
    ctx.advance(60);
    const aid = `a-late-${ctx.clock.t}`;
    ctx.db
      .prepare("INSERT INTO assets (id, project_id, filename, stored_path, mime, size, kind, created_at) VALUES (?, ?, 'x.jpg', '/x', 'image/jpeg', 1, 'shot_image', ?)")
      .run(aid, p.id, ctx.now().toISOString());
    ctx.advance(5);
    cmd.updateShot(ctx, shots[1].id, { action: 'פעולה חדשה', imagePrompt: 'prompt חדש' });
    ctx.advance(5);
    cmd.updateShot(ctx, shots[1].id, { previewAssetId: aid });
    expect(prod.stalePreviewShots(ctx, p.id).size).toBe(0);
    // ושינוי אמיתי אחרי ההצמדה עדיין מסמן אותה
    ctx.advance(5);
    cmd.updateShot(ctx, shots[1].id, { imagePrompt: 'prompt אחר' });
    expect([...prod.stalePreviewShots(ctx, p.id)]).toEqual([shots[1].id]);
    // אוהד אישר את השוט אחרי השינוי (Roll Taxi 20.12, שוטים 3/7/13) — ראה וקיבל, אז זה לא "תמונה ישנה"
    ctx.advance(5);
    cmd.setShotApproval(ctx, shots[1].id, 'approved');
    expect(prod.stalePreviewShots(ctx, p.id).size).toBe(0);
  });

  it('תיקון מהיר ומדויק: באנלימיטד — בלי סקילים, הכל במקביל, עריכה של התמונה הנוכחית; בקרדיטים — הטייק הקודם הוא הרפרנס הראשון', async () => {
    const ctx = makeCtx();
    const { p, shots } = await editingWithImages(ctx);
    withClaude(ctx);
    const before = listMedia(ctx.db, p.id, 'frame').find((m) => m.shotId === shots[0].id)!;
    cmd.requestShotFix(ctx, shots[0].id, 'נראה AI', { apply: false });
    cmd.fixAndRegenerate(ctx, p.id);
    await drain(ctx);
    const [task] = agentTasks(ctx, p.id);
    expect(task.prompt).toContain('QUICK FIX');
    expect(task.prompt).toContain(`/api/media/${before.id}/file`);
    expect(task.prompt).not.toContain('relevant skills');

    const ctx2 = makeCtx();
    const e2 = await editingWithImages(ctx2);
    cmd.updateProject(ctx2, e2.p.id, { settings: { hfRoute: 'credits' } });
    withClaude(ctx2);
    const prev = listMedia(ctx2.db, e2.p.id, 'frame').find((m) => m.shotId === e2.shots[1].id)!;
    cmd.requestShotFix(ctx2, e2.shots[1].id, 'בלי חתימה', { apply: false });
    cmd.fixAndRegenerate(ctx2, e2.p.id);
    await drain(ctx2);
    const next = nextHfRun(ctx2)!;
    expect(next.items).toHaveLength(1);
    expect(next.items[0].references[0]).toBe(`/api/media/${prev.id}/file`);
    expect(next.items[0].prompt).toMatch(/^EDIT the first reference image/);
    expect(next.items[0].prompt).toContain('fixed:');
  });
  it('תיקון מהכרטיס (כותבים ושולחים) → Claude מתקן ותמונה חדשה נשלחת לבד, בלי לחיצה נוספת', async () => {
    const ctx = makeCtx();
    const { p, shots } = await editingWithImages(ctx);
    withClaude(ctx);
    const app = await buildApp(ctx);
    const r = await app.inject({ method: 'POST', url: `/api/shots/${shots[0].id}/request-revision`, payload: { note: 'יותר אור' } });
    expect(r.statusCode).toBe(200);
    // תיקון שני על שוט אחר לפני שהראשון הסתיים — נכנס לאותה משימה
    await app.inject({ method: 'POST', url: `/api/shots/${shots[1].id}/request-revision`, payload: { note: 'בלי חתימה' } });
    await drain(ctx);
    for (const s of [shots[0], shots[1]]) {
      const after = getShot(ctx.db, s.id)!;
      expect(after.approval).toBe('approved');
      expect(after.imagePrompt).toMatch(/^fixed:/);
    }
    const tasks = agentTasks(ctx, p.id);
    expect(tasks).toHaveLength(1);
    expect(tasks[0].prompt).toContain(shots[0].id);
    expect(tasks[0].prompt).toContain(shots[1].id);
    expect(Object.keys((await app.inject({ method: 'GET', url: `/api/projects/${p.id}/storyboard` })).json().imageQueued)).toEqual(
      expect.arrayContaining([shots[0].id, shots[1].id]),
    );
  });

  it('תיקון מהכרטיס בפרויקט שלא על היגספילד — רק מתקן, בלי ליצור תמונה בתשלום', async () => {
    const ctx = makeCtx();
    const { p, shots } = await editingWithImages(ctx);
    cmd.updateProject(ctx, p.id, { settings: { generator: 'kie' } });
    withClaude(ctx);
    const app = await buildApp(ctx);
    await app.inject({ method: 'POST', url: `/api/shots/${shots[0].id}/request-revision`, payload: { note: 'יותר אור' } });
    await drain(ctx);
    expect(getShot(ctx.db, shots[0].id)!.approval).toBe('pending');
    expect(agentTasks(ctx, p.id)).toHaveLength(0);
    expect(listMedia(ctx.db, p.id, 'frame').filter((m) => m.status === 'rejected')).toHaveLength(0);
  });

  it('שתי הערות רצופות לאותו שוט — שתיהן נכנסות לתיקון, הראשונה לא נדרסת', async () => {
    const ctx = makeCtx();
    const { p, shots } = await editingWithImages(ctx);
    let seen = '';
    (ctx.providers.text.claude as any).json = async (_n: string, _s: object, _sys: string, user: string) => {
      seen = user;
      const cur = JSON.parse(user.split('— CURRENT (JSON):\n')[1].split('\n\nDIRECTOR')[0]);
      return { data: { shot: { ...cur, imagePrompt: `fixed: ${cur.imagePrompt}` }, changed: ['x'] }, model: 'claude-test' };
    };
    const app = await buildApp(ctx);
    await app.inject({ method: 'POST', url: `/api/shots/${shots[0].id}/request-revision`, payload: { note: 'יותר אור' } });
    await app.inject({ method: 'POST', url: `/api/shots/${shots[0].id}/request-revision`, payload: { note: 'בלי טלפון באוויר' } });
    await drain(ctx);
    const after = getShot(ctx.db, shots[0].id)!;
    expect(after.approval).toBe('approved');
    expect(after.revisionNote).toContain('יותר אור');
    expect(after.revisionNote).toContain('בלי טלפון באוויר');
    expect(seen).toContain('יותר אור');
    expect(seen).toContain('בלי טלפון באוויר');
    expect(agentTasks(ctx, p.id)).toHaveLength(1);
  });

  it('קרדיטים: הרצה אחרת רצה — התמונה החדשה לא נעלמת, היא מסומנת "בדרך" ונשלחת לבד כשההרצה מסתיימת', async () => {
    const ctx = makeCtx();
    const { p, shots } = await editingWithImages(ctx);
    cmd.updateProject(ctx, p.id, { settings: { hfRoute: 'credits' } });
    withClaude(ctx);
    ctx.db
      .prepare("INSERT INTO hf_runs (id, project_id, stage, scope, status, total, done, credits, error, requested_at) VALUES ('busy', ?, 'images', 'all', 'running', 1, 0, 0, '', ?)")
      .run(p.id, ctx.now().toISOString());
    const app = await buildApp(ctx);
    await app.inject({ method: 'POST', url: `/api/shots/${shots[0].id}/request-revision`, payload: { note: 'יותר אור' } });
    await drain(ctx);
    expect(getShot(ctx.db, shots[0].id)!.approval).toBe('approved');
    const sb = (await app.inject({ method: 'GET', url: `/api/projects/${p.id}/storyboard` })).json();
    expect(sb.imageQueued[shots[0].id]).toBe('queued');
    // ההרצה עוד רצה — נשאר בהמתנה
    expect(retryDeferredShotImages(ctx)).toHaveLength(0);
    ctx.db.prepare("UPDATE hf_runs SET status = 'done' WHERE id = 'busy'").run();
    expect(retryDeferredShotImages(ctx)).toEqual([{ projectId: p.id, shotIds: [shots[0].id] }]);
    const next = nextHfRun(ctx)!;
    expect(next.items.map((i: any) => i.shotId)).toEqual([shots[0].id]);
    expect(next.items[0].prompt).toContain('fixed:');
    // לא נשלח פעמיים
    expect(retryDeferredShotImages(ctx)).toHaveLength(0);
  });

  it('אנלימיטד: משימה כללית כבר ממתינה בתור — תיקון מהכרטיס פותח משימה משלו ולא נזרק', async () => {
    const ctx = makeCtx();
    const { p, shots } = await editingWithImages(ctx);
    withClaude(ctx);
    ctx.db
      .prepare("INSERT INTO agent_tasks (id, project_id, kind, stage, scope, status, title, prompt, requested_at) VALUES ('gen', ?, 'hf_unlimited', 'images', 'all', 'queued', 'כללי', 'x', ?)")
      .run(p.id, ctx.now().toISOString());
    const app = await buildApp(ctx);
    await app.inject({ method: 'POST', url: `/api/shots/${shots[1].id}/request-revision`, payload: { note: 'בלי חתימה' } });
    await drain(ctx);
    const tasks = agentTasks(ctx, p.id);
    expect(tasks).toHaveLength(2);
    expect(tasks.some((t) => t.prompt.includes(shots[1].id))).toBe(true);
  });
});

