import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { currentStoryboard, getMedia, listScripts, listShots } from '../src/db/repo.js';
import { drain } from '../src/jobs/worker.js';
import * as cmd from '../src/workflow/commands.js';
import * as prod from '../src/workflow/production.js';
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

  it('הפניות לטייק שנמחק מתנקות: אישורי חדר התיקונים נמחקים, הערות וסבב עריכה נשארים בלי הפניה', async () => {
    const { ctx, p, sid, frame } = await setup();
    const f1 = frame();
    const at = ctx.now().toISOString();
    ctx.db.prepare('INSERT INTO review_approvals (project_id, media_id, shot_id, approved_at) VALUES (?, ?, ?, ?)').run(p.id, f1.id, sid, at);
    ctx.db
      .prepare("INSERT INTO review_notes (id, project_id, media_id, shot_id, shot_number, kind, at_sec, text, done, revision_id, created_at) VALUES ('n1', ?, ?, ?, 1, 'shot', NULL, 'הערה', 0, NULL, ?)")
      .run(p.id, f1.id, sid, at);
    ctx.db.prepare("INSERT INTO edit_runs (id, project_id, status, edl, media_id, requested_at) VALUES ('e1', ?, 'done', '{}', ?, ?)").run(p.id, f1.id, at);
    prod.deleteMedia(ctx, f1.id);
    expect(ctx.db.prepare('SELECT COUNT(*) AS n FROM review_approvals WHERE media_id = ?').get(f1.id)).toEqual({ n: 0 });
    expect(ctx.db.prepare("SELECT media_id, text FROM review_notes WHERE id = 'n1'").get()).toEqual({ media_id: null, text: 'הערה' });
    expect(ctx.db.prepare("SELECT media_id FROM edit_runs WHERE id = 'e1'").get()).toEqual({ media_id: null });
  });
});
