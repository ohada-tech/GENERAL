import { describe, expect, it } from 'vitest';
import { edlSchema } from '@apos/shared';
import { buildApp } from '../src/app.js';
import { currentStoryboard, getMedia, listScripts, listShots } from '../src/db/repo.js';
import { drain } from '../src/jobs/worker.js';
import * as cmd from '../src/workflow/commands.js';
import * as prod from '../src/workflow/production.js';
import { usageFor } from '../src/services/usage.js';
import { makeCtx, projectWithBrief, sampleMedia } from './helpers.js';

/** פרויקט עם סטורי בורד מאושר, מוכן להעלאת טייקים לשוט הראשון */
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
  const frame = (variant = false) =>
    prod.addExternalMedia(ctx, p.id, { kind: 'frame', shotId: sid, data: sampleMedia().png, mime: 'image/png', filename: 'f.png', model: 'Nano Banana Pro 2K', variant });
  const clip = (model: string, variant = false) =>
    prod.addExternalMedia(ctx, p.id, { kind: 'clip', shotId: sid, data: Buffer.from('fake mp4 bytes'), mime: 'video/mp4', filename: 'c.mp4', source: 'higgsfield-credits', model, variant });
  const app = await buildApp(ctx);
  const storyboard = async () => (await app.inject({ method: 'GET', url: `/api/projects/${p.id}/storyboard` })).json();
  return { ctx, p, sid, shotNumber: shots[0].number, frame, clip, app, storyboard };
}

describe('מחיקת טייק (DELETE /api/media/:id)', () => {
  it('טייק תמונה שלא אושר נמחק: יוצא מ-frameTakes, התצוגה חוזרת לטייק שנשאר, ונרשם אירוע', async () => {
    const { ctx, p, sid, shotNumber, frame, app, storyboard } = await setup();
    const f1 = frame();
    const f2 = frame(true);
    expect(getMedia(ctx.db, f2.id)!.status).toBe('ready');
    const before = await storyboard();
    expect((before.frameTakes[sid] as { id: string }[]).map((t) => t.id)).toEqual([f1.id, f2.id]);
    expect(before.frames[sid].mediaId).toBe(f2.id);

    const r = await app.inject({ method: 'DELETE', url: `/api/media/${f2.id}` });
    expect(r.statusCode).toBe(200);
    expect(getMedia(ctx.db, f2.id)).toBeNull();

    const after = await storyboard();
    expect((after.frameTakes[sid] as { id: string }[]).map((t) => t.id)).toEqual([f1.id]);
    expect(after.frames[sid].mediaId).toBe(f1.id);
    const ev = ctx.db.prepare("SELECT message FROM events WHERE project_id = ? AND type = 'media.deleted'").all(p.id) as { message: string }[];
    expect(ev.map((e) => e.message)).toEqual([`נמחק טייק v2 (תמונה) משוט ${shotNumber}`]);
  });

  it('טייק מאושר לא נמחק — 409 עם הודעה בעברית, והוא נשאר', async () => {
    const { ctx, sid, frame, app, storyboard } = await setup();
    const f1 = frame();
    prod.setItemApproval(ctx, f1.id, true);
    const r = await app.inject({ method: 'DELETE', url: `/api/media/${f1.id}` });
    expect(r.statusCode).toBe(409);
    expect(JSON.stringify(r.json())).toContain('טייק מאושר');
    expect(getMedia(ctx.db, f1.id)!.status).toBe('approved');
    expect((await storyboard()).frameTakes[sid].map((t: { id: string }) => t.id)).toEqual([f1.id]);
  });

  it('טייק שלא קיים — 404', async () => {
    const { app } = await setup();
    const r = await app.inject({ method: 'DELETE', url: '/api/media/no-such-take' });
    expect(r.statusCode).toBe(404);
  });

  it('טייק הנפשה נמחק: יוצא מ-clipTakes, השאר נשארים', async () => {
    const { ctx, p, sid, shotNumber, clip, app, storyboard } = await setup();
    const k1 = clip('Kling 3.0');
    const w2 = clip('Happy Wan Prime · 1080p', true);
    const s3 = clip('Seedance 2.0 Pro', true);
    const r = await app.inject({ method: 'DELETE', url: `/api/media/${w2.id}` });
    expect(r.statusCode).toBe(200);
    const takes = (await storyboard()).clipTakes[sid] as { id: string; engine: { short: string } }[];
    expect(takes.map((t) => t.id)).toEqual([k1.id, s3.id]);
    expect(takes.map((t) => t.engine.short)).toEqual(['Kling', 'Seedance']);
    const ev = ctx.db.prepare("SELECT message FROM events WHERE project_id = ? AND type = 'media.deleted'").get(p.id) as { message: string };
    expect(ev.message).toBe(`נמחק טייק v2 (הנפשה) משוט ${shotNumber}`);
  });

  it('רק טייק של שוט נמחק: סרטון וקריינות מקבלים 409 ונשארים', async () => {
    const { ctx, p, app } = await setup();
    const at = ctx.now().toISOString();
    const add = (id: string, kind: string) =>
      ctx.db
        .prepare("INSERT INTO media (id, project_id, shot_id, kind, version, status, provider, created_at, updated_at) VALUES (?, ?, NULL, ?, 1, 'ready', 'ffmpeg', ?, ?)")
        .run(id, p.id, kind, at, at);
    add('fin1', 'final');
    add('vo1', 'voiceover');
    for (const id of ['fin1', 'vo1']) {
      const r = await app.inject({ method: 'DELETE', url: `/api/media/${id}` });
      expect(r.statusCode).toBe(409);
      expect(getMedia(ctx.db, id)).not.toBeNull();
    }
  });

  it('העלות של טייק שנמחק נשארת בתקציב ובעלות הפרויקט, ויומן היגספילד נשאר בלי הפניה', async () => {
    const { ctx, p, sid, frame } = await setup();
    frame();
    const f2 = frame(true);
    ctx.db.prepare("UPDATE media SET provider = 'kie', cost_credits = 40 WHERE id = ?").run(f2.id);
    const at = ctx.now().toISOString();
    ctx.db.prepare("INSERT INTO hf_runs (id, project_id, stage, scope, status, requested_at) VALUES ('r1', ?, 'images', 'all', 'done', ?)").run(p.id, at);
    ctx.db
      .prepare("INSERT INTO hf_run_items (id, run_id, project_id, shot_id, kind, status, media_id, est_credits, credits, updated_at) VALUES ('i1', 'r1', ?, ?, 'frame', 'done', ?, 40, 40, ?)")
      .run(p.id, sid, f2.id, at);
    const spent = prod.spentCredits(ctx, p.id);
    const kie = usageFor(ctx, p.id)!.kieCredits;
    expect(kie).toBe(40);
    prod.deleteMedia(ctx, f2.id);
    expect(prod.spentCredits(ctx, p.id)).toBe(spent);
    expect(usageFor(ctx, p.id)!.kieCredits).toBe(kie);
    expect(ctx.db.prepare("SELECT media_id, credits FROM hf_run_items WHERE id = 'i1'").get()).toEqual({ media_id: null, credits: 40 });
  });

  it('מספר הגרסה של טייק שנמחק לא חוזר', async () => {
    const { ctx, frame } = await setup();
    frame();
    const f2 = frame(true);
    expect(f2.version).toBe(2);
    prod.deleteMedia(ctx, f2.id);
    expect(getMedia(ctx.db, frame(true).id)!.version).toBe(3);
  });

  it('טייק שעריכה בתור צריכה לא נמחק; אחרי שהעריכה הסתיימה — נמחק', async () => {
    const { ctx, p, sid, clip, app } = await setup();
    clip('Kling 3.0');
    const c2 = clip('Seedance 2.0 Pro', true);
    const edl = { width: 1080, height: 1920, durationSec: 2, clips: [{ shotId: sid, src: `media:${c2.id}`, start: 0, end: 2 }] };
    expect(edlSchema.safeParse(edl).success).toBe(true);
    ctx.db.prepare("INSERT INTO edit_runs (id, project_id, status, round, edl, requested_at) VALUES ('e1', ?, 'queued', 3, ?, ?)").run(p.id, JSON.stringify(edl), ctx.now().toISOString());
    const r = await app.inject({ method: 'DELETE', url: `/api/media/${c2.id}` });
    expect(r.statusCode).toBe(409);
    expect(JSON.stringify(r.json())).toContain('סבב 3');
    expect(getMedia(ctx.db, c2.id)).not.toBeNull();
    ctx.db.prepare("UPDATE edit_runs SET status = 'done' WHERE id = 'e1'").run();
    expect((await app.inject({ method: 'DELETE', url: `/api/media/${c2.id}` })).statusCode).toBe(200);
  });

  it('אחרי מחיקה: הפעולה נרשמת ביומן עם הפרויקט, והקובץ לא חוזר לספריית PHOTOEDIT', async () => {
    const { ctx, p, frame, app } = await setup();
    frame();
    const f2 = frame(true);
    const assetId = getMedia(ctx.db, f2.id)!.assetId;
    expect((await app.inject({ method: 'DELETE', url: `/api/media/${f2.id}` })).statusCode).toBe(200);
    expect(ctx.db.prepare("SELECT project_id FROM action_log WHERE method = 'DELETE' AND ref = ?").get(f2.id)).toEqual({ project_id: p.id });
    const lib = (await app.inject({ method: 'GET', url: `/api/photoedit/sources/${p.id}` })).json() as { images: { id: string }[] };
    expect(lib.images.map((i) => i.id)).not.toContain(`a:${assetId}`);
    expect(lib.images.map((i) => i.id)).not.toContain(`m:${f2.id}`);
  });
});
