import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { currentStoryboard, getShot, listMedia, listScripts, listShots } from '../src/db/repo.js';
import { drain } from '../src/jobs/worker.js';
import * as cmd from '../src/workflow/commands.js';
import * as prod from '../src/workflow/production.js';
import { makeCtx, projectWithBrief, sampleMedia } from './helpers.js';

function multipart(fields: Record<string, string>, files: Record<string, { name: string; type: string; body: string | Buffer }>) {
  const boundary = '----si' + Math.random().toString(16).slice(2);
  const chunks: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const [k, f] of Object.entries(files)) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"; filename="${f.name}"\r\nContent-Type: ${f.type}\r\n\r\n`));
    chunks.push(Buffer.isBuffer(f.body) ? f.body : Buffer.from(f.body));
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

async function withStoryboard(ctx: ReturnType<typeof makeCtx>) {
  const p = projectWithBrief(ctx);
  cmd.updateProject(ctx, p.id, { settings: { generator: 'higgsfield' } });
  cmd.completeBrief(ctx, p.id);
  await drain(ctx);
  const v = listScripts(ctx.db, p.id)[0];
  cmd.approveScriptInternal(ctx, v.id);
  cmd.recordClientApproval(ctx, v.id, { approvedBy: 'לקוח' });
  await drain(ctx);
  return { p, shots: listShots(ctx.db, currentStoryboard(ctx.db, p.id)!.id) };
}

const DOC = JSON.stringify({ format: 'photoedit', version: 1, width: 4, height: 4, layers: [] });
const png = () => sampleMedia().png;
const frameOf = (ctx: ReturnType<typeof makeCtx>, pid: string, sid: string) => prod.latestMedia(ctx, pid).latest.get(`frame:${sid}`);

describe('החלפת התמונה של שוט', () => {
  it('ידנית: בטיוטה בלי תמונה מההפקה — תמונת השוט; עם תמונה מההפקה — גרסה חדשה שמחליפה אותה', async () => {
    const ctx = makeCtx();
    const { p, shots } = await withStoryboard(ctx);
    const app = await buildApp(ctx);
    // כל העלאה היא תמונה אחרת (קובץ זהה לא פותח גרסה חדשה — same-take.test.ts)
    let n = 0;
    const up = (sid: string) => app.inject({ method: 'POST', url: `/api/shots/${sid}/image`, ...multipart({}, { file: { name: 'mine.png', type: 'image/png', body: Buffer.concat([png(), Buffer.from(`mine${++n}`)]) } }) });

    const r1 = await up(shots[0].id);
    expect(r1.statusCode).toBe(201);
    expect(r1.json().target).toBe('preview');
    expect(getShot(ctx.db, shots[0].id)!.previewAssetId).toBe(r1.json().assetId);

    // סטורי בורד מאושר עם תמונה מההפקה — ההעלאה מחליפה את התמונה שמוצגת
    for (const s of shots) cmd.setShotApproval(ctx, s.id, 'approved');
    cmd.approveStoryboard(ctx, p.id);
    const gen = prod.addExternalMedia(ctx, p.id, { kind: 'frame', shotId: shots[1].id, data: png(), mime: 'image/png', filename: 'g.png', source: 'higgsfield-unlimited' });
    const r2 = await up(shots[1].id);
    expect(r2.json().target).toBe('frame');
    const now = frameOf(ctx, p.id, shots[1].id)!;
    expect(now.id).toBe(r2.json().mediaId);
    expect(now.version).toBe(gen.version + 1);
    expect(listMedia(ctx.db, p.id, 'frame').find((m) => m.id === gen.id)!.status).toBe('rejected');

    // גם כשהסטורי בורד נפתח מחדש לעריכה
    cmd.reopenStoryboard(ctx, p.id);
    const r3 = await up(shots[1].id);
    expect(r3.json().target).toBe('frame');
    expect(frameOf(ctx, p.id, shots[1].id)!.id).toBe(r3.json().mediaId);
    await app.close();
  });

  it('PHOTOEDIT: מסמך מקושר לשוט — כל שמירה מעדכנת את אותה גרסה, ואחרי אישור נפתחת גרסה חדשה', async () => {
    const ctx = makeCtx();
    const { p, shots } = await withStoryboard(ctx);
    for (const s of shots) cmd.setShotApproval(ctx, s.id, 'approved');
    cmd.approveStoryboard(ctx, p.id);
    const sid = shots[0].id;
    prod.addExternalMedia(ctx, p.id, { kind: 'frame', shotId: sid, data: png(), mime: 'image/png', filename: 'g.png', source: 'higgsfield-unlimited' });
    const app = await buildApp(ctx);
    const save = (fields: Record<string, string>, render = true) =>
      app.inject({
        method: 'POST',
        url: '/api/photoedit/docs',
        ...multipart({ name: 'שוט 1', projectId: p.id, width: '4', height: '4', ...fields }, {
          doc: { name: 'doc.json', type: 'application/json', body: DOC },
          ...(render ? { render: { name: 'shot.png', type: 'image/png', body: png() } } : {}),
        }),
      });

    // שמירה ראשונה (מיד אחרי הפתיחה, בלי תמונה) — מקשרת בלבד
    const first = (await save({ shotId: sid }, false)).json();
    expect(first.shotId).toBe(sid);
    expect(first.shotImage).toBeUndefined();
    const before = frameOf(ctx, p.id, sid)!;
    // עדיין אין מסמך שהתמונה הנוכחית באה ממנו
    expect((await app.inject({ url: `/api/photoedit/docs?shotId=${sid}` })).json().docs).toEqual([]);

    const s1 = (await save({ id: first.id })).json();
    expect(s1.shotImage).toEqual({ ok: true });
    const v1 = frameOf(ctx, p.id, sid)!;
    expect(v1.version).toBe(before.version + 1);
    expect((v1.params as { photoeditDocId?: string }).photoeditDocId).toBe(first.id);
    expect((await app.inject({ url: `/api/photoedit/docs?shotId=${sid}` })).json().docs.map((d: { id: string }) => d.id)).toEqual([first.id]);

    // שמירה אוטומטית נוספת: אותה גרסה, קובץ חדש (התמונה מתרעננת), והקובץ הקודם לא נשאר
    await save({ id: first.id });
    const v1b = frameOf(ctx, p.id, sid)!;
    expect(v1b.id).toBe(v1.id);
    expect(v1b.assetId).not.toBe(v1.assetId);
    expect(ctx.db.prepare('SELECT 1 FROM assets WHERE id = ?').get(v1.assetId!)).toBeUndefined();

    // אחרי אישור: השמירה הבאה פותחת גרסה חדשה, המאושרת לא משתנה בשקט
    ctx.db.prepare("UPDATE media SET status = 'approved' WHERE id = ?").run(v1b.id);
    expect(frameOf(ctx, p.id, sid)!.status).toBe('approved');
    await save({ id: first.id });
    const v2 = frameOf(ctx, p.id, sid)!;
    expect(v2.id).not.toBe(v1b.id);
    expect(v2.version).toBe(v1b.version + 1);
    await app.close();
  });
});
