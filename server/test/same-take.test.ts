import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { currentStoryboard, getMedia, listMedia, listScripts, listShots } from '../src/db/repo.js';
import { drain } from '../src/jobs/worker.js';
import * as cmd from '../src/workflow/commands.js';
import * as prod from '../src/workflow/production.js';
import { makeCtx, projectWithBrief, sampleMedia } from './helpers.js';

const pic = (tag: string) => Buffer.concat([sampleMedia().png, Buffer.from(tag)]);
const form = (body: Buffer) => {
  const b = '----same';
  return {
    headers: { 'content-type': `multipart/form-data; boundary=${b}` },
    payload: Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: image/png\r\n\r\n`), body, Buffer.from(`\r\n--${b}--\r\n`)]),
  };
};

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
  const app = await buildApp(ctx);
  const sid = shots[0].id;
  const take = async (body: Buffer, q = '', shot = sid) => {
    ctx.advance(10);
    return (await app.inject({ method: 'POST', url: `/api/projects/${p.id}/media/upload?kind=frame&shotId=${shot}${q}`, ...form(body) })).json();
  };
  const image = async (body: Buffer) => {
    ctx.advance(10);
    return (await app.inject({ method: 'POST', url: `/api/shots/${sid}/image`, ...form(body) })).json();
  };
  const takes = () => listMedia(ctx.db, p.id, 'frame').filter((m) => m.shotId === sid);
  const shown = () => prod.latestMedia(ctx, p.id).latest.get(`frame:${sid}`)!.id;
  return { ctx, p, shots, take, image, takes, shown };
}

describe('אותו קובץ לא נפתח כטייק שני', { timeout: 30_000 }, () => {
  it('טייק עם הערה ואז אותו קובץ כתמונת השוט: טייק אחד, עם ההערה, והוא המוצג', async () => {
    const t = await setup();
    const a = await t.take(pic('a'), `&model=Nano&note=${encodeURIComponent('עיבוד')}`);
    expect(await t.image(pic('a'))).toMatchObject({ target: 'frame', mediaId: a.id, reused: true });
    expect(t.takes()).toHaveLength(1);
    expect(getMedia(t.ctx.db, a.id)).toMatchObject({ note: 'עיבוד', model: 'Nano', status: 'ready' });
  });

  it('טייק ישן שהועלה שוב חוזר להיות התמונה, בלי אישור אוטומטי. טייק חדש אחריו מחליף אותו', async () => {
    const t = await setup();
    const a = await t.take(pic('a'));
    const b = await t.take(pic('b'));
    expect(t.shown()).toBe(b.id);
    expect((await t.take(pic('a'))).id).toBe(a.id);
    expect(t.shown()).toBe(a.id);
    expect([a, b].map((m) => getMedia(t.ctx.db, m.id)!.status)).toEqual(['ready', 'rejected']);
    const c = await t.take(pic('c'));
    expect(t.shown()).toBe(c.id);
    expect(t.takes()).toHaveLength(3);
  });

  it('כטייק נוסף (variant) לא נוגע בבחירה ולא באישור, ובשוט אחר זה טייק חדש', async () => {
    const t = await setup();
    const a = await t.take(pic('a'), '&variant=1');
    const b = await t.take(pic('b'));
    prod.pickVersion(t.ctx, b.id);
    expect((await t.take(pic('a'), '&variant=1')).id).toBe(a.id);
    expect(t.shown()).toBe(b.id);
    expect((await t.take(pic('b'))).status).toBe('approved');
    expect((await t.take(pic('a'), '', t.shots[1].id)).id).not.toBe(a.id);
    expect(t.takes()).toHaveLength(2);
  });
});
