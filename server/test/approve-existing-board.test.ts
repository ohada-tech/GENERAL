import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { currentStoryboard, listGates, listMedia, listScripts, listShots } from '../src/db/repo.js';
import { drain } from '../src/jobs/worker.js';
import * as cmd from '../src/workflow/commands.js';
import * as prod from '../src/workflow/production.js';
import { makeCtx, projectWithBrief, sampleMedia } from './helpers.js';

/** פרויקט היגספילד עם סטורי בורד בטיוטה, ותמונה שהועלתה לכל שוט (בלי טייקים של ההפקה) */
async function boardWithImages(opts: { skipFirst?: boolean } = {}) {
  const ctx = makeCtx();
  const p = projectWithBrief(ctx);
  cmd.updateProject(ctx, p.id, { settings: { generator: 'higgsfield' } });
  cmd.completeBrief(ctx, p.id);
  await drain(ctx);
  const v = listScripts(ctx.db, p.id)[0];
  cmd.approveScriptInternal(ctx, v.id);
  cmd.recordClientApproval(ctx, v.id, { approvedBy: 'לקוח' });
  await drain(ctx);
  const app = await buildApp(ctx);
  const shots = listShots(ctx.db, currentStoryboard(ctx.db, p.id)!.id);
  for (const s of opts.skipFirst ? shots.slice(1) : shots) {
    const b = '----x';
    const body = Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="s${s.number}.png"\r\nContent-Type: image/png\r\n\r\n`), sampleMedia().png, Buffer.from(`\r\n--${b}--\r\n`)]);
    const up = await app.inject({ method: 'POST', url: `/api/projects/${p.id}/assets?kind=shot_image`, headers: { 'content-type': `multipart/form-data; boundary=${b}` }, payload: body });
    cmd.updateShot(ctx, s.id, { previewAssetId: up.json().id });
  }
  const approve = () => app.inject({ method: 'POST', url: `/api/projects/${p.id}/production/images/approve-existing`, payload: {} });
  return { ctx, p, app, shots, approve };
}

describe('אשר סטורי בורד קיים', () => {
  it('מאשר סטורי בורד פתוח ואת התמונות שבו, בלי ליצור כלום, וההנפשה יוצאת במסלול ובמודל שנבחרו', async () => {
    const { ctx, p, app, shots, approve } = await boardWithImages();
    const r = await approve();
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ approved: true, adopted: shots.length });
    expect(currentStoryboard(ctx.db, p.id)!.status).toBe('approved');
    expect(listGates(ctx.db, p.id).images?.approvedAt).toBeTruthy();
    const frames = listMedia(ctx.db, p.id, 'frame');
    expect(frames).toHaveLength(shots.length);
    expect(frames.every((m) => m.status === 'approved')).toBe(true);
    expect((await app.inject({ url: `/api/media/${frames[0].id}/file` })).statusCode).toBe(200);
    expect(ctx.kie.created).toHaveLength(0);
    expect(prod.externalRequests(ctx, p.id).images).toHaveLength(0);

    // לחיצה חוזרת: לא משכפלת
    expect((await approve()).json()).toEqual({ approved: true, adopted: 0 });
    expect(listMedia(ctx.db, p.id, 'frame')).toHaveLength(shots.length);

    const t = await app.inject({ method: 'POST', url: `/api/projects/${p.id}/agent`, payload: { kind: 'hf_unlimited', stage: 'animation', scope: 'all', group: 'all', model: 'seedance-2', resolution: '720p' } });
    expect(t.statusCode).toBeLessThan(300);
    expect(t.json().title).toContain('Seedance 2.0');
    const h = await app.inject({ method: 'POST', url: `/api/projects/${p.id}/production/animation/hf-run`, payload: { scope: 'pilot', custom: true, group: 'all', model: 'kling-3.0', resolution: '720p' } });
    expect(h.statusCode).toBe(201);
  });

  it('"הצעד הבא" הוא לאשר ולא לייצר מחדש: לא יוצאת הרצת תמונות', async () => {
    const { ctx, p, app } = await boardWithImages();
    cmd.approveStoryboard(ctx, p.id);
    const r = (await app.inject({ method: 'POST', url: `/api/projects/${p.id}/next` })).json();
    expect(r.navigate).toBe('storyboard');
    expect(r.label).toContain('אשר סטורי בורד קיים');
    expect((await app.inject({ url: `/api/projects/${p.id}/agent` })).json()).toHaveLength(0);
  });

  it('חסרה תמונה בשוט: מסרב ולא משנה כלום', async () => {
    const { ctx, p, approve } = await boardWithImages({ skipFirst: true });
    const r = await approve();
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toContain('אין תמונה');
    expect(currentStoryboard(ctx.db, p.id)!.status).toBe('draft');
    expect(listMedia(ctx.db, p.id, 'frame')).toHaveLength(0);
  });

  it('הערת תיקון פתוחה או הרצת תמונות פעילה: מסרב', async () => {
    const { ctx, p, shots, approve } = await boardWithImages();
    ctx.db.prepare("UPDATE shots SET approval = 'needs_revision', revision_note = 'חיוך' WHERE id = ?").run(shots[0].id);
    expect((await approve()).json().error).toContain('הערת תיקון');
    ctx.db.prepare("UPDATE shots SET approval = 'approved' WHERE id = ?").run(shots[0].id);
    cmd.approveStoryboard(ctx, p.id);
    const { requestAgentTask, cancelTask } = await import('../src/services/agent-tasks.js');
    const t = requestAgentTask(ctx, p.id, { kind: 'hf_unlimited', stage: 'images', scope: 'all' });
    expect((await approve()).statusCode).toBe(409);
    cancelTask(ctx, t.id);
    expect((await approve()).json().adopted).toBe(shots.length);
  });

  it('טייק שנדחה לא מוחלף בשקט בתמונה הישנה', async () => {
    const { ctx, p, shots, approve } = await boardWithImages();
    cmd.approveStoryboard(ctx, p.id);
    const m = prod.addExternalMedia(ctx, p.id, { kind: 'frame', shotId: shots[0].id, data: sampleMedia().png, mime: 'image/png', filename: 'a.png' });
    prod.regenerateItem(ctx, m.id, 'שיער קצר');
    expect((await approve()).statusCode).toBe(409);
  });
});
