import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { json, uid } from '../src/db/db.js';
import { filmShots, sentCut, shotFrames } from '../src/services/cut-room.js';
import { buildRenderPlan } from '../src/services/render.js';
import * as cmd from '../src/workflow/commands.js';
import { makeCtx } from './helpers.js';

type Ctx = ReturnType<typeof makeCtx>;

/** סטורי בורד מאושר עם קליפ מאושר לכל שוט, ושלבים מאושרים עד העריכה */
async function film(clipSec: Array<number | null> = [5, 5, 2.5], planned = [2, 3, 2]) {
  const ctx: Ctx = makeCtx();
  const p = cmd.createProject(ctx, { name: 'ספוט — תדמית', clientName: 'ספוט' });
  const at = ctx.now().toISOString();
  const script = uid();
  ctx.db.exec('PRAGMA foreign_keys = OFF');
  const cols = (t: string) => (ctx.db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string; notnull: number; dflt_value: string | null; type: string }>);
  const insert = (t: string, v: Record<string, unknown>) => {
    const row: Record<string, unknown> = { ...v };
    for (const c of cols(t)) if (c.notnull && c.dflt_value === null && !(c.name in row)) row[c.name] = c.name.endsWith('_at') ? at : c.type === 'INTEGER' ? 1 : c.name === 'id' ? uid() : '{}';
    const k = Object.keys(row);
    ctx.db.prepare(`INSERT INTO ${t} (${k.join(',')}) VALUES (${k.map(() => '?').join(',')})`).run(...(Object.values(row) as never[]));
  };
  const sb = uid();
  insert('storyboards', { id: sb, project_id: p.id, status: 'approved', script_version_id: script, version: 1 });
  const ids = planned.map((d, i) => {
    const id = uid();
    insert('shots', { id, storyboard_id: sb, number: i + 1, fields: json({ narration: `שורה ${i + 1}`, durationSec: d }) });
    return id;
  });
  const media = (kind: string, shot: string | null, status: string, sec: number | null, provider = 'manual') => {
    const asset = uid();
    insert('assets', { id: asset, project_id: p.id, kind, filename: 'x.mp4', mime: 'video/mp4', size: 1, stored_path: '/nowhere/x.mp4' });
    const id = uid();
    insert('media', { id, project_id: p.id, shot_id: shot, kind, version: 1, status, provider, model: '', prompt: '', params: '{}', asset_id: asset, note: '', duration_sec: sec });
    return id;
  };
  ids.forEach((id, i) => media('clip', id, 'approved', clipSec[i]!));
  const final = media('final', null, 'ready', 7, 'ffmpeg');
  for (const stage of ['images', 'animation', 'audio']) insert('stage_gates', { project_id: p.id, stage, approved_at: at });
  const app = await buildApp(ctx);
  const url = `/api/projects/${p.id}/cut`;
  const get = async () => (await app.inject({ url })).json();
  const post = (lengths: unknown) => app.inject({ method: 'POST', url: `${url}/send`, payload: { lengths } });
  const put = (lengths: unknown) => app.inject({ method: 'PUT', url, payload: { lengths } });
  const cut = (...n: number[]) => Object.fromEntries(ids.map((id, i) => [id, n[i]]));
  return { ctx, p, ids, final, get, post, put, cut, media };
}

describe('חדר עריכה', () => {
  it('נפתח עם האורכים של הסרט, שומר טיוטה, ושליחה מרכיבה גרסה חדשה לפי האורכים', async () => {
    const f = await film();
    const r = await f.get();
    expect(r.missing).toEqual([]);
    expect(r.shots.map((s: any) => [s.frames, s.max])).toEqual([[60, 150], [90, 150], [60, 75]]);
    expect(r.final).toMatchObject({ id: f.final, own: true });

    expect((await f.put(f.cut(75, 75, 60))).statusCode).toBe(200);
    expect((await f.get()).draft).toEqual(f.cut(75, 75, 60));
    // טיוטה לא משנה את הסרט
    expect(sentCut(f.ctx, f.p.id)).toBeNull();

    const sent = await f.post(f.cut(80, 70, 60));
    expect(sent.statusCode, sent.body).toBe(200);
    expect(sent.json()).toMatchObject({ sent: true, changed: 2 });
    expect(sentCut(f.ctx, f.p.id)).toEqual(f.cut(80, 70, 60));
    const after = await f.get();
    expect(after.shots.map((s: any) => s.frames)).toEqual([80, 70, 60]);
    expect(after.final).toMatchObject({ version: 2, status: 'generating' });
    expect(f.ctx.db.prepare("SELECT count(*) AS n FROM jobs WHERE type = 'edit.render'").get()).toMatchObject({ n: 1 });
    // בזמן רינדור לא נשלחת עוד גרסה
    expect((await f.post(f.cut(70, 80, 60))).statusCode).toBeGreaterThanOrEqual(400);
    // חדר התיקונים מציג את הזמנים של הסרט החדש
    const { reviewRoom } = await import('../src/services/review-room.js');
    expect(reviewRoom(f.ctx, f.p.id).shots.map((s) => Math.round(s.startSec * 30))).toEqual([0, 80, 150]);
  });

  it('דוחה אורך סרט אחר, שוט קצר מדי, חומר שאין בקליפ ושוטים שהשתנו', async () => {
    const f = await film();
    expect((await f.post(f.cut(60, 90, 61))).statusCode).toBe(409);
    expect((await f.post(f.cut(14, 136, 60))).statusCode).toBe(400);
    expect((await f.post(f.cut(60, 74, 76))).statusCode).toBe(400);
    expect((await f.post({ [f.ids[0]!]: 100 })).statusCode).toBe(409);
    expect((await f.post(f.cut(60, 90, 60))).statusCode).toBeGreaterThanOrEqual(400);
    expect((await f.post(null)).statusCode).toBe(400);
    expect((await f.get()).final.version).toBe(1);
  });

  it('אומר איזה קליפ חסר, וטיוטה ישנה לא נפתחת על סרט שהשתנה', async () => {
    const f = await film();
    await f.put(f.cut(75, 75, 60));
    f.ctx.db.prepare('UPDATE shots SET hidden = 1 WHERE id = ?').run(f.ids[2]!);
    expect((await f.get()).draft).toBeNull();
    f.ctx.db.prepare("UPDATE media SET status = 'rejected' WHERE shot_id = ?").run(f.ids[1]!);
    expect((await f.get()).missing).toEqual(['שוט 2: אין קליפ מאושר']);
    expect(filmShots(f.ctx, f.p.id)).toHaveLength(2);
  });

  it('אף פעם לא יותר פריימים ממה שיש בקליפ', () => {
    expect(shotFrames(5.5, 5.04)).toBe(151);
    expect(shotFrames(5.5, null)).toBe(165);
    expect(shotFrames(3, 5, 200)).toBe(150);
    expect(shotFrames(3, 5, 20)).toBe(20);
  });

  it('ההרכבה חותכת לפי פריימים כשהאורכים נקבעו, ובלי זה נשארת כמו שהייתה', () => {
    const base = { voice: null, music: null, width: 1080, height: 1920, output: '/m/f.mp4' };
    const cut = buildRenderPlan({ ...base, clips: [{ path: '/a.mp4', durationSec: 53 / 30, frames: 53 }] }, null, '/w');
    expect(cut.parts[0]!.args.join(' ')).toContain('trim=end_frame=53');
    const plain = buildRenderPlan({ ...base, clips: [{ path: '/a.mp4', durationSec: 2 }] }, null, '/w');
    expect(plain.parts[0]!.args.join(' ')).toContain('trim=0:2.00,setpts=PTS-STARTPTS,scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,fps=30,format=yuv420p,setsar=1');
  });
});
