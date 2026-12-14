import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { currentStoryboard, listMedia, listRefsForStoryboard, listScripts, listShots } from '../src/db/repo.js';
import { drain } from '../src/jobs/worker.js';
import * as cmd from '../src/workflow/commands.js';
import * as prod from '../src/workflow/production.js';
import { nextHfRun } from '../src/services/hf-runs.js';
import { makeCtx, projectWithBrief, sampleMedia } from './helpers.js';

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

function multipart(name: string, mime: string, data: Buffer) {
  const boundary = '----apos' + Math.random().toString(16).slice(2);
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${mime}\r\n\r\n`),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { payload: body, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

describe('📎 תמונה בתיקון שוט', () => {
  it('התמונה נשמרת כרפרנס מאושר, Claude יודע עליה, והיא נשלחת למודל מיד אחרי הטייק הנוכחי', async () => {
    const ctx = makeCtx();
    const { p, shots } = await editingWithImages(ctx);
    cmd.updateProject(ctx, p.id, { settings: { hfRoute: 'credits' } });
    let userPrompt = '';
    (ctx.providers.text.claude as any).json = async (_n: string, _s: object, _sys: string, user: string) => {
      userPrompt = user;
      const cur = JSON.parse(user.split('— CURRENT (JSON):\n')[1].split('\n\nDIRECTOR')[0]);
      return { data: { shot: { ...cur, imagePrompt: `fixed: ${cur.imagePrompt}` }, changed: ['לפי התמונה'] }, model: 'claude-test' };
    };
    const app = await buildApp(ctx);
    const up = await app.inject({ method: 'POST', url: `/api/shots/${shots[0].id}/fix-image?note=${encodeURIComponent('הכיסא כמו בתמונה')}`, ...multipart('chair.png', 'image/png', sampleMedia().png) });
    expect(up.statusCode).toBe(201);
    const ref = up.json();
    expect(ref).toMatchObject({ shotId: shots[0].id, category: 'fix', status: 'approved' });
    expect(ref.imageUrl).toMatch(/^\/api\/assets\/[^/]+\/file$/);
    expect((await app.inject({ method: 'GET', url: ref.imageUrl })).statusCode).toBe(200);

    // לא תמונה → נדחה
    const bad = await app.inject({ method: 'POST', url: `/api/shots/${shots[0].id}/fix-image`, ...multipart('a.txt', 'text/plain', Buffer.from('x')) });
    expect(bad.statusCode).toBe(400);

    const prev = listMedia(ctx.db, p.id, 'frame').find((m) => m.shotId === shots[0].id)!;
    await app.inject({ method: 'POST', url: `/api/shots/${shots[0].id}/request-revision`, payload: { note: 'הכיסא כמו בתמונה' } });
    await drain(ctx);
    expect(userPrompt).toContain('ATTACHED 1 REFERENCE IMAGE');
    expect(userPrompt).toContain('הכיסא כמו בתמונה');

    const next = nextHfRun(ctx)!;
    const item = next.items.find((i: any) => i.shotId === shots[0].id)!;
    expect(item.references[0]).toBe(`/api/media/${prev.id}/file`);
    expect(item.references[1]).toBe(ref.imageUrl);
    // התמונה של התיקון לא הופכת לתמונה של שוט אחר
    expect(listRefsForStoryboard(ctx.db, shots[0].storyboardId).filter((r) => r.shotId !== shots[0].id && r.category === 'fix')).toHaveLength(0);
  });
});
