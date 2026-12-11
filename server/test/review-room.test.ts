import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { uid } from '../src/db/db.js';
import * as cmd from '../src/workflow/commands.js';
import { makeCtx } from './helpers.js';

/** גרסה מוכנה של הסרטון (תוצר עריכה עם קובץ) */
function addCut(ctx: ReturnType<typeof makeCtx>, projectId: string) {
  const at = ctx.now().toISOString();
  const assetId = uid();
  ctx.db
    .prepare('INSERT INTO assets (id, project_id, kind, filename, mime, size, stored_path, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(assetId, projectId, 'final', 'cut.mp4', 'video/mp4', 10, '/nowhere/cut.mp4', at);
  const id = uid();
  ctx.db
    .prepare("INSERT INTO media (id, project_id, shot_id, kind, version, status, provider, model, prompt, params, asset_id, note, created_at, updated_at) VALUES (?, ?, NULL, 'final', 1, 'ready', 'manual', '', '', '{}', ?, '', ?, ?)")
    .run(id, projectId, assetId, at, at);
  return id;
}

describe('חדר תיקונים', () => {
  it('מוצע כשגרסה ראשונה מוכנה, הערות לפי פריים נשלחות לסבב תיקונים 1, ואחרי שכותבים בו — ההצעה נעלמת', async () => {
    const ctx = makeCtx();
    const p = cmd.createProject(ctx, { name: 'סופיה — סרטון תדמית', clientName: 'סופיה' });
    const app = await buildApp(ctx);
    const detail = async () => (await app.inject({ url: `/api/projects/${p.id}` })).json();

    expect((await detail()).reviewOffer).toBe(false);
    const cut = addCut(ctx, p.id);
    expect((await detail()).reviewOffer).toBe(true);

    const room = (await app.inject({ url: `/api/projects/${p.id}/review` })).json();
    expect(room.versions).toMatchObject([{ id: cut, number: 1 }]);
    expect(room.offer).toBe(true);

    expect((await app.inject({ method: 'POST', url: `/api/projects/${p.id}/review/notes`, payload: { text: '  ' } })).statusCode).toBe(400);
    const n1 = (await app.inject({ method: 'POST', url: `/api/projects/${p.id}/review/notes`, payload: { mediaId: cut, kind: 'frame', atSec: 7.34, text: 'הלוגו\nמטושטש' } })).json();
    expect(n1).toMatchObject({ kind: 'frame', atSec: 7.3, text: 'הלוגו מטושטש', revisionId: null });
    await app.inject({ method: 'POST', url: `/api/projects/${p.id}/review/notes`, payload: { mediaId: cut, kind: 'vo', text: 'הקריינות איטית' } });
    const n3 = (await app.inject({ method: 'POST', url: `/api/projects/${p.id}/review/notes`, payload: { mediaId: cut, text: 'נכתב בטעות' } })).json();
    await app.inject({ method: 'DELETE', url: `/api/review-notes/${n3.id}` });
    expect((await detail()).reviewOffer).toBe(false);

    const sent = (await app.inject({ method: 'POST', url: `/api/projects/${p.id}/review/send` })).json();
    expect(sent.sent).toBe(2);
    expect(sent.round.number).toBe(1);
    expect(sent.round.items.map((i: any) => i.text)).toEqual(['0:07 · פריים: הלוגו מטושטש', 'קריינות: הקריינות איטית']);
    // נשלחו — לא נשלחות שוב, ולא נמחקות
    expect((await app.inject({ method: 'POST', url: `/api/projects/${p.id}/review/send` })).statusCode).toBe(409);
    expect((await app.inject({ method: 'DELETE', url: `/api/review-notes/${n1.id}` })).statusCode).toBe(409);

    // הערה חדשה נוספת לסבב הפתוח
    await app.inject({ method: 'POST', url: `/api/projects/${p.id}/review/notes`, payload: { mediaId: cut, kind: 'text', text: 'פסיק מיותר' } });
    const again = (await app.inject({ method: 'POST', url: `/api/projects/${p.id}/review/send` })).json();
    expect(again.round.number).toBe(1);
    expect(again.round.items).toHaveLength(3);
  });

  it('אישור שוט בגרסה: נשמר, מבוטל, ושוט של פרויקט אחר נדחה', async () => {
    const ctx = makeCtx();
    const p = cmd.createProject(ctx, { name: 'סופיה — סרטון', clientName: 'סופיה' });
    const app = await buildApp(ctx);
    const cut = addCut(ctx, p.id);
    await app.inject({ method: 'POST', url: `/api/projects/${p.id}/storyboard/import`, payload: { shots: [{ action: 'פתיחה', durationSec: 3 }, { action: 'סיום', durationSec: 2 }] } });
    const room0 = (await app.inject({ url: `/api/projects/${p.id}/review` })).json();
    expect(room0.shots).toHaveLength(2);
    expect(room0.approvals).toEqual([]);
    const sid = room0.shots[0].id;
    const ok = await app.inject({ method: 'POST', url: `/api/projects/${p.id}/review/approve`, payload: { shotId: sid, mediaId: cut } });
    expect(ok.statusCode).toBe(200);
    expect((await app.inject({ url: `/api/projects/${p.id}/review` })).json().approvals).toMatchObject([{ shotId: sid, mediaId: cut }]);
    await app.inject({ method: 'POST', url: `/api/projects/${p.id}/review/approve`, payload: { shotId: sid, mediaId: cut, approved: false } });
    expect((await app.inject({ url: `/api/projects/${p.id}/review` })).json().approvals).toEqual([]);
    const other = cmd.createProject(ctx, { name: 'אחר', clientName: 'אחר' });
    expect((await app.inject({ method: 'POST', url: `/api/projects/${other.id}/review/approve`, payload: { shotId: sid } })).statusCode).toBe(404);
  });

  it('"לא צריך" מסתיר את ההצעה; גם פרויקט שנמסר מחוץ למערכת מקבל הצעה', async () => {
    const ctx = makeCtx();
    const p = cmd.createProject(ctx, { name: 'קבע לי תור', clientName: 'קבע לי תור' });
    const app = await buildApp(ctx);
    cmd.markDelivered(ctx, p.id, { note: 'v1' });
    expect((await app.inject({ url: `/api/projects/${p.id}` })).json().reviewOffer).toBe(true);
    await app.inject({ method: 'PATCH', url: `/api/projects/${p.id}`, payload: { settings: { reviewRoom: 'dismissed' } } });
    expect((await app.inject({ url: `/api/projects/${p.id}` })).json().reviewOffer).toBe(false);
  });
});
