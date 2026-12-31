import { hfVideoCredits, hfVideoParams, hfVideoRes } from '@apos/shared';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { currentStoryboard, getProject, listMedia, listScripts, listShots } from '../src/db/repo.js';
import { drain } from '../src/jobs/worker.js';
import { projectState } from '../src/services/views.js';
import * as cmd from '../src/workflow/commands.js';
import * as prod from '../src/workflow/production.js';
import { makeCtx, projectWithBrief, sampleMedia } from './helpers.js';

async function readyProject(ctx: ReturnType<typeof makeCtx>) {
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
  return { p, shots };
}

describe('Higgsfield mode (Claude / manual uploads)', () => {
  it('אישור כל השוטים בלחיצה אחת, ואז אפשר לאשר את הסטורי בורד', async () => {
    const ctx = makeCtx();
    const p = projectWithBrief(ctx);
    cmd.completeBrief(ctx, p.id);
    await drain(ctx);
    const v = listScripts(ctx.db, p.id)[0];
    cmd.approveScriptInternal(ctx, v.id);
    cmd.recordClientApproval(ctx, v.id, { approvedBy: 'לקוח' });
    await drain(ctx);
    const shots = listShots(ctx.db, currentStoryboard(ctx.db, p.id)!.id);
    cmd.setShotApproval(ctx, shots[0].id, 'approved');
    const app = await buildApp(ctx);
    const r = (await app.inject({ method: 'POST', url: `/api/projects/${p.id}/shots/approve-all` })).json();
    expect(r.approved).toBe(shots.length - 1);
    expect(listShots(ctx.db, currentStoryboard(ctx.db, p.id)!.id).every((s) => s.approval === 'approved')).toBe(true);
    cmd.approveStoryboard(ctx, p.id);
    expect((await app.inject({ method: 'POST', url: `/api/projects/${p.id}/shots/approve-all` })).statusCode).toBe(409);
  });

  it('never calls KIE for frames, lists what is waiting, and accepts uploads per shot', async () => {
    const ctx = makeCtx();
    const { p, shots } = await readyProject(ctx);
    cmd.approveStoryboard(ctx, p.id); // המשך אוטומטי פותח את השלב — בלי יצירה ב-KIE
    expect(ctx.kie.created).toHaveLength(0);
    const req = prod.externalRequests(ctx, p.id);
    expect(req.images).toHaveLength(shots.length);
    expect(req.images[0]!.prompt.length).toBeGreaterThan(0);

    const png = sampleMedia().png;
    for (const s of shots) prod.addExternalMedia(ctx, p.id, { kind: 'frame', shotId: s.id, data: png, mime: 'image/png', filename: 'f.png', source: 'higgsfield-unlimited' });
    expect(prod.externalRequests(ctx, p.id).images).toHaveLength(0);
    expect(projectState(ctx, getProject(ctx.db, p.id)!).stages.find((s) => s.key === 'storyboard')!.status).toBe('waiting_internal');

    // בקשת גרסה חדשה: לא נוצר כלום ב-KIE, השוט חוזר לרשימה עם ההערה
    const first = listMedia(ctx.db, p.id, 'frame').find((m) => m.shotId === shots[0].id)!;
    prod.regenerateItem(ctx, first.id, 'שיער קצר יותר');
    expect(ctx.kie.created).toHaveLength(0);
    const again = prod.externalRequests(ctx, p.id).images;
    expect(again).toHaveLength(1);
    expect(again[0]!.feedback).toBe('שיער קצר יותר');
    prod.addExternalMedia(ctx, p.id, { kind: 'frame', shotId: shots[0].id, data: png, mime: 'image/png', filename: 'v2.png', source: 'higgsfield-credits', hfCredits: 2 });
    expect(listMedia(ctx.db, p.id, 'frame').find((m) => m.shotId === shots[0].id && m.version === 2)?.params.hfCredits).toBe(2);

    prod.approveStage(ctx, p.id, 'images');
    expect(ctx.kie.created).toHaveLength(0);
    const clips = prod.externalRequests(ctx, p.id).animation;
    expect(clips).toHaveLength(shots.length);
    expect((clips[0] as any).approvedFrame.fileUrl).toMatch(/^\/api\/media\//);
    expect(() => prod.addExternalMedia(ctx, p.id, { kind: 'clip', shotId: shots[0].id, data: png, mime: 'image/png', filename: 'x.png' })).toThrow(/לא מתאים/);
  });

  it('מסלול היגספילד: אנלימיטד כברירת מחדל, עלות בקרדיטים לכל שלב, והמסלול עובר ל-Claude', async () => {
    const ctx = makeCtx();
    const { p, shots } = await readyProject(ctx);
    cmd.approveStoryboard(ctx, p.id);
    expect(prod.externalRequests(ctx, p.id).project.hfRoute).toBe('unlimited');
    const images = prod.productionOverview(ctx, p.id).stages.find((s) => s.stage === 'images')!;
    expect(images.hfCredits).toBe(shots.length * 2); // Nano Banana 2K = 2 קרדיטים
    expect(images.fullEstimate.usd).toBe(0); // שום חיוב ב-KIE
    expect(prod.productionOverview(ctx, p.id).stages.find((s) => s.stage === 'animation')!.hfCredits).toBeGreaterThan(0);
    cmd.updateProject(ctx, p.id, { settings: { hfRoute: 'credits' } });
    expect(prod.externalRequests(ctx, p.id).project.hfRoute).toBe('credits');
    expect(prod.productionOverview(ctx, p.id).hfRoute).toBe('credits');
  });

  it('הרצה בהיגספילד בלחיצה: רק במסלול קרדיטים, פיילוט = שוט אחד, העובד מקבל מה להריץ ומדווח', async () => {
    const ctx = makeCtx();
    const { p, shots } = await readyProject(ctx);
    cmd.approveStoryboard(ctx, p.id);
    const app = await buildApp(ctx);
    const run = (scope: string) => app.inject({ method: 'POST', url: `/api/projects/${p.id}/production/images/hf-run`, payload: { scope } });
    expect((await run('pilot')).statusCode).toBe(409); // אנלימיטד — לא מכאן
    cmd.updateProject(ctx, p.id, { settings: { hfRoute: 'credits', imageModel: 'nano-banana-pro' } });
    const r = (await run('pilot')).json();
    expect(r).toMatchObject({ status: 'queued', total: 1, credits: 2, scope: 'pilot' });
    expect((await run('all')).statusCode).toBe(409); // כבר רצה הרצה בשלב
    const next = (await app.inject({ url: '/api/hf/next' })).json();
    expect(next.items).toHaveLength(1);
    expect(next.items[0]).toMatchObject({ kind: 'frame', job: 'nano_banana_pro', params: { resolution: '2k' } });
    expect((await app.inject({ url: '/api/hf/next' })).statusCode).toBe(204);
    await app.inject({ method: 'POST', url: `/api/hf/runs/${r.id}`, payload: { done: 1, status: 'done' } });
    const ov = prod.productionOverview(ctx, p.id).stages.find((s) => s.stage === 'images')!;
    expect(ov.hfRun).toMatchObject({ status: 'done', done: 1 });
    const all = (await run('all')).json();
    expect(all.total, JSON.stringify(all)).toBe(shots.length);
  });

  it('הנפשת שוטי פנים לחוד בקרדיטים עם מודל שנבחר — גם כשהפרויקט על אנלימיטד', async () => {
    const ctx = makeCtx();
    const { p, shots } = await readyProject(ctx);
    expect(shots.length).toBeGreaterThan(1);
    for (const s of shots) cmd.updateShot(ctx, s.id, { character: '', imagePrompt: 'Product on a table', animationPrompt: 'slow push in', action: 'product', shotType: 'wide' });
    cmd.updateShot(ctx, shots[0].id, { character: 'Dana, 30, the customer' });
    for (const s of shots) cmd.setShotApproval(ctx, s.id, 'approved');
    cmd.approveStoryboard(ctx, p.id);
    const png = sampleMedia().png;
    for (const s of shots) prod.addExternalMedia(ctx, p.id, { kind: 'frame', shotId: s.id, data: png, mime: 'image/png', filename: 'f.png', source: 'higgsfield-unlimited' });
    prod.approveStage(ctx, p.id, 'images');
    const app = await buildApp(ctx);
    const run = (payload: object) => app.inject({ method: 'POST', url: `/api/projects/${p.id}/production/animation/hf-run`, payload });
    expect((await run({ scope: 'all' })).statusCode).toBe(409); // אנלימיטד — הכפתור הרגיל לא רץ
    expect((await run({ scope: 'all', faces: true, model: 'nope' })).statusCode).toBe(400);
    const r = (await run({ scope: 'all', faces: true, model: 'seedance-2' })).json();
    expect(r).toMatchObject({ status: 'queued', total: 1, faces: true, model: 'seedance-2' });
    const next = (await app.inject({ url: '/api/hf/next' })).json();
    expect(next.items).toHaveLength(1);
    expect(next.items[0]).toMatchObject({ shotId: shots[0].id, kind: 'clip', job: 'seedance_2_0' });
    expect(next.items[0].startImage).toMatch(/^\/api\/media\//);
  });

  it('הנפשה מותאמת: חלוקה לפנים / שאר עם מודל לכל קבוצה, בקרדיטים או באנלימיטד, בכל מסלול פרויקט', async () => {
    const ctx = makeCtx();
    const { p, shots } = await readyProject(ctx);
    for (const s of shots) cmd.updateShot(ctx, s.id, { character: '', imagePrompt: 'Product on a table', animationPrompt: 'slow push in', action: 'product', shotType: 'wide' });
    cmd.updateShot(ctx, shots[0].id, { character: 'Dana, 30, the customer' });
    for (const s of shots) cmd.setShotApproval(ctx, s.id, 'approved');
    cmd.approveStoryboard(ctx, p.id);
    const png = sampleMedia().png;
    for (const s of shots) prod.addExternalMedia(ctx, p.id, { kind: 'frame', shotId: s.id, data: png, mime: 'image/png', filename: 'f.png', source: 'higgsfield-unlimited' });
    prod.approveStage(ctx, p.id, 'images');
    const app = await buildApp(ctx);
    // קרדיטים, שתי הקבוצות במודלים שונים — הפרויקט על אנלימיטד
    const r = (
      await app.inject({ method: 'POST', url: `/api/projects/${p.id}/production/animation/hf-run`, payload: { scope: 'all', custom: true, group: 'all', faceModel: 'seedance-2', otherModel: 'kling-3.0' } })
    ).json();
    expect(r).toMatchObject({ status: 'queued', total: shots.length, group: 'all', faceModel: 'seedance-2', otherModel: 'kling-3.0' });
    const next = (await app.inject({ url: '/api/hf/next' })).json();
    const jobs = Object.fromEntries(next.items.map((i: { shotId: string; job: string }) => [i.shotId, i.job]));
    expect(jobs[shots[0].id]).toBe('seedance_2_0');
    expect(jobs[shots[1].id]).toBe('kling3_0');
    await app.inject({ method: 'POST', url: `/api/hf/runs/${r.id}`, payload: { done: 0, status: 'failed', error: 'test' } });
    // רק השוטים בלי פנים, במודל אחד
    const o = (await app.inject({ method: 'POST', url: `/api/projects/${p.id}/production/animation/hf-run`, payload: { scope: 'all', custom: true, group: 'others', model: 'seedance-2-mini' } })).json();
    expect(o).toMatchObject({ total: shots.length - 1, group: 'others' });
    // אנלימיטד: שוטי הפנים במודל שנבחר — ההוראות ל-Claude כוללות את השוט והמודל
    const t = (await app.inject({ method: 'POST', url: `/api/projects/${p.id}/agent`, payload: { kind: 'hf_unlimited', stage: 'animation', scope: 'all', group: 'faces', model: 'kling-3.0' } })).json();
    expect(t.title).toContain('שוטי פנים');
    const task = (await app.inject({ url: '/api/agent/next' })).json();
    expect(task.prompt).toContain(`id ${shots[0].id}, face shot) → Kling 3.0`);
    expect(task.prompt).not.toContain(shots[1].id);
    expect((await app.inject({ method: 'POST', url: `/api/projects/${p.id}/agent`, payload: { kind: 'hf_unlimited', stage: 'animation', group: 'others', model: 'nope' } })).statusCode).toBe(400);
  });

  it('איכות הנפשה: 720p / 1080p / 2K / 4K — פרמטר ל-CLI, עלות, ונפילה לאיכות הנתמכת במודל', async () => {
    expect(hfVideoRes('kling-3.0', '2k')).toBe('1080p');
    expect(hfVideoRes('seedance-2-mini', '4k')).toBe('720p');
    expect(hfVideoParams('kling-3.0', '4k')).toEqual({ mode: '4k' });
    expect(hfVideoCredits('seedance-2', 5, '1080p')).toBe(60);
    expect(hfVideoCredits('kling-3.0', 5)).toBe(8.75);
    expect(hfVideoCredits('kling-4.0', 5, '1080p')).toBe(18.75);
    expect(hfVideoParams('kling-4.0', null)).toEqual({ mode: 'image-to-video', resolution: '720p' });
    const ctx = makeCtx();
    const { p, shots } = await readyProject(ctx);
    for (const s of shots) cmd.updateShot(ctx, s.id, { character: '', imagePrompt: 'Product on a table', animationPrompt: 'slow push in', action: 'product', shotType: 'wide' });
    cmd.updateShot(ctx, shots[0].id, { character: 'Dana, 30, the customer' });
    for (const s of shots) cmd.setShotApproval(ctx, s.id, 'approved');
    cmd.approveStoryboard(ctx, p.id);
    const png = sampleMedia().png;
    for (const s of shots) prod.addExternalMedia(ctx, p.id, { kind: 'frame', shotId: s.id, data: png, mime: 'image/png', filename: 'f.png', source: 'higgsfield-unlimited' });
    prod.approveStage(ctx, p.id, 'images');
    const app = await buildApp(ctx);
    const url = `/api/projects/${p.id}/production/animation/hf-run`;
    expect((await app.inject({ method: 'POST', url, payload: { scope: 'all', custom: true, group: 'all', resolution: '8k' } })).statusCode).toBe(400);
    const r = (
      await app.inject({
        method: 'POST',
        url,
        payload: { scope: 'all', custom: true, group: 'all', faceModel: 'seedance-2', otherModel: 'kling-3.0', faceResolution: '1080p', otherResolution: '4k' },
      })
    ).json();
    expect(r).toMatchObject({ faceResolution: '1080p', otherResolution: '4k' });
    const expected = shots.reduce((a, s, i) => a + (i === 0 ? hfVideoCredits('seedance-2', s.durationSec || 5, '1080p') : hfVideoCredits('kling-3.0', s.durationSec || 5, '4k')), 0);
    expect(r.credits).toBe(Math.round(expected * 100) / 100);
    const next = (await app.inject({ url: '/api/hf/next' })).json();
    const byShot = Object.fromEntries(next.items.map((i: { shotId: string }) => [i.shotId, i]));
    expect(byShot[shots[0].id].params).toMatchObject({ resolution: '1080p' });
    expect(byShot[shots[1].id].params).toMatchObject({ mode: '4k' });
    // אנלימיטד: האיכות עוברת להוראות ל-Claude
    await app.inject({ method: 'POST', url: `/api/hf/runs/${r.id}`, payload: { done: 0, status: 'failed', error: 'test' } });
    await app.inject({ method: 'POST', url: `/api/projects/${p.id}/agent`, payload: { kind: 'hf_unlimited', stage: 'animation', scope: 'all', group: 'others', model: 'kling-3.0', resolution: '2k' } });
    const task = (await app.inject({ url: '/api/agent/next' })).json();
    expect(task.prompt).toContain('→ Kling 3.0 at 1080p');
    // Kling 4 בלי איכות שנבחרה: kling4_0, תמיד מהתמונה וב-720p שעליו חושבה העלות
    const k4 = (await app.inject({ method: 'POST', url, payload: { scope: 'pilot', custom: true, group: 'others', model: 'kling-4.0' } })).json();
    expect(k4).toMatchObject({ status: 'queued', model: 'kling-4.0' });
    const k4next = (await app.inject({ url: '/api/hf/next' })).json();
    expect(k4next.items[0]).toMatchObject({ job: 'kling4_0', params: { mode: 'image-to-video', resolution: '720p' } });
    let prev = k4.id;
    for (const [model, resolution, job, params, credits] of [
      ['seedance-2.5', '1080p', 'seedance_2_5', { mode: 'omni_reference', resolution: '1080p' }, 80],
      ['seedance-2.5-draft', '1080p', 'seedance_2_5', { mode: 'omni_reference', resolution: '480p', draft: 'true' }, 15],
      ['happy-wan', '4k', 'happy_wan', { resolution: '1080p' }, 20],
      ['happy-wan-prime', undefined, 'happy_wan_prime', { resolution: '720p' }, 15],
    ] as const) {
      await app.inject({ method: 'POST', url: `/api/hf/runs/${prev}`, payload: { done: 0, status: 'failed', error: 'test' } });
      expect(hfVideoCredits(model, 5, resolution)).toBe(credits);
      const run = (await app.inject({ method: 'POST', url, payload: { scope: 'pilot', custom: true, group: 'others', model, resolution } })).json();
      expect(run).toMatchObject({ status: 'queued', model });
      const it0 = (await app.inject({ url: '/api/hf/next' })).json().items[0];
      expect(it0).toMatchObject({ job, params });
      expect(it0.startImage).toBeTruthy();
      prev = run.id;
    }
    // Kling 2.5 Turbo: רק באנלימיטד
    await app.inject({ method: 'POST', url: `/api/hf/runs/${prev}`, payload: { done: 0, status: 'failed', error: 'test' } });
    const no = await app.inject({ method: 'POST', url, payload: { scope: 'pilot', custom: true, group: 'others', model: 'kling-2.5-turbo' } });
    expect(no.statusCode).toBe(400);
    expect(no.json().error).toContain('אנלימיטד');
  });

  it('משימה ל-Claude מכפתור: אנלימיטד פיילוט ובדיקת איכות, העובד מקבל הוראות ומדווח', async () => {
    const ctx = makeCtx();
    const { p } = await readyProject(ctx);
    cmd.approveStoryboard(ctx, p.id);
    const app = await buildApp(ctx);
    const t = (await app.inject({ method: 'POST', url: `/api/projects/${p.id}/agent`, payload: { kind: 'hf_unlimited', stage: 'images', scope: 'pilot' } })).json();
    expect(t).toMatchObject({ status: 'queued', title: expect.stringContaining('פיילוט') });
    expect((await app.inject({ method: 'POST', url: `/api/projects/${p.id}/agent`, payload: { kind: 'hf_unlimited', stage: 'images' } })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: `/api/projects/${p.id}/agent`, payload: { kind: 'hf_unlimited', stage: 'animation' } })).statusCode).toBe(409); // אין תמונות מאושרות
    const next = (await app.inject({ url: '/api/agent/next' })).json();
    expect(next.prompt).toContain('UNLIMITED ONLY');
    expect(next.prompt).toContain('only the FIRST pending shot');
    await app.inject({ method: 'POST', url: `/api/agent/${t.id}`, payload: { status: 'done', result: 'נוצרה תמונה אחת' } });
    const list = (await app.inject({ url: `/api/projects/${p.id}/agent` })).json();
    expect(list[0]).toMatchObject({ status: 'done', result: 'נוצרה תמונה אחת' });
    const png = sampleMedia().png;
    const m = prod.addExternalMedia(ctx, p.id, { kind: 'frame', shotId: listShots(ctx.db, currentStoryboard(ctx.db, p.id)!.id)[0].id, data: png, mime: 'image/png', filename: 'f.png', source: 'higgsfield-unlimited' });
    const qa = (await app.inject({ method: 'POST', url: `/api/media/${m.id}/qa`, payload: { verdict: 'fail', note: 'יד עם שש אצבעות' } })).json();
    expect(qa.params.qa).toMatchObject({ verdict: 'fail', note: 'יד עם שש אצבעות' });
    expect(qa.status).not.toBe('approved');
  });

  it('תיקון נקודתי, תיקון לפי QA, וריאציות ובחירת טייק — בלחיצה', async () => {
    const ctx = makeCtx();
    const { p, shots } = await readyProject(ctx);
    cmd.approveStoryboard(ctx, p.id);
    cmd.updateProject(ctx, p.id, { settings: { hfRoute: 'credits' } });
    const app = await buildApp(ctx);
    const png = sampleMedia().png;
    const up = (shotId: string, variant = false) => prod.addExternalMedia(ctx, p.id, { kind: 'frame', shotId, data: png, mime: 'image/png', filename: 'f.png', source: 'higgsfield-credits', variant });
    const m1 = up(shots[0].id);
    up(shots[1].id);

    // תיקון נקודתי: ההערה נשמרת והשוט נשלח לריצה לבד
    const fix = (await app.inject({ method: 'POST', url: `/api/media/${m1.id}/fix`, payload: { feedback: 'יד שמאל קטועה' } })).json();
    expect(fix).toMatchObject({ route: 'credits', run: { total: 1, status: 'queued' } });
    const next = (await app.inject({ url: '/api/hf/next' })).json();
    expect(next.items).toHaveLength(1);
    expect(next.items[0]).toMatchObject({ shotId: shots[0].id, feedback: 'יד שמאל קטועה' });
    await app.inject({ method: 'POST', url: `/api/hf/runs/${fix.run.id}`, payload: { done: 1, status: 'done' } });

    // וריאציות: 3 טייקים לאותו שוט, בלי לדחות את הקיים
    const m2 = up(shots[0].id);
    const v = (await app.inject({ method: 'POST', url: `/api/media/${m2.id}/variants`, payload: { count: 3 } })).json();
    expect(v.run).toMatchObject({ total: 3 });
    const vn = (await app.inject({ url: '/api/hf/next' })).json();
    expect(vn.items).toHaveLength(3);
    expect(vn.items.every((i: any) => i.variant)).toBe(true);
    await app.inject({ method: 'POST', url: `/api/hf/runs/${v.run.id}`, payload: { done: 3, status: 'done' } });
    up(shots[0].id, true);
    up(shots[0].id, true);
    const versions = (await app.inject({ url: `/api/media/${m2.id}/versions` })).json();
    expect(versions.filter((x: any) => x.status === 'ready').length).toBe(3);

    // בחירה בהשוואה: הטייק הנבחר מאושר ומוצג, האחרים נדחים
    await app.inject({ method: 'POST', url: `/api/media/${m2.id}/pick` });
    const latest = prod.latestMedia(ctx, p.id).latest.get(`frame:${shots[0].id}`)!;
    expect(latest.id).toBe(m2.id);
    expect(latest.status).toBe('approved');
    expect((await app.inject({ url: `/api/media/${m2.id}/versions` })).json().filter((x: any) => x.status === 'ready')).toHaveLength(0);

    // תיקון כל מה שנפסל ב-QA
    const m3 = prod.latestMedia(ctx, p.id).latest.get(`frame:${shots[1].id}`)!;
    await app.inject({ method: 'POST', url: `/api/media/${m3.id}/qa`, payload: { verdict: 'fail', note: 'המוצר קטן מדי' } });
    const fq = (await app.inject({ method: 'POST', url: `/api/projects/${p.id}/production/images/fix-qa` })).json();
    expect(fq).toMatchObject({ count: 1, route: 'credits' });
  });

  it('a revocable Claude access token works instead of the password', async () => {
    const ctx = makeCtx();
    ctx.config.auth.password = 'pw-1';
    const app = await buildApp(ctx);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: 'pw-1' } });
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const created = await app.inject({ method: 'POST', url: '/api/settings/operator-token', headers: { cookie } });
    const token = created.json().token as string;
    expect(token).toMatch(/^apos_/);
    expect((await app.inject({ url: '/api/dashboard', headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/dashboard', headers: { authorization: 'Bearer apos_wrong' } })).statusCode).toBe(401);
    await app.inject({ method: 'DELETE', url: '/api/settings/operator-token', headers: { cookie } });
    expect((await app.inject({ url: '/api/dashboard', headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(401);
    await app.close();
  });
});
