import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { listScripts } from '../src/db/repo.js';
import { drain } from '../src/jobs/worker.js';
import * as cmd from '../src/workflow/commands.js';
import { makeCtx, projectWithBrief } from './helpers.js';

describe('Client trail (what was sent, what came back, what was fixed)', { timeout: 30_000 }, () => {
  it('marks sent versions, revisions after client feedback, and unsent descendants', async () => {
    const ctx = makeCtx();
    const p = projectWithBrief(ctx);
    cmd.completeBrief(ctx, p.id);
    await drain(ctx);
    const v1 = listScripts(ctx.db, p.id)[0];
    const app = await buildApp(ctx);

    // נשלח בקישור ונפתח
    const link = (await app.inject({ method: 'POST', url: `/api/scripts/${v1.id}/share`, payload: {} })).json();
    await app.inject({ url: `/s/${link.token}` });

    // הערות לקוח על v1 ← תיקון v2
    cmd.saveScriptVersion(ctx, p.id, { content: v1.content, parentId: v1.id, changeNote: 'תיקון' });
    const v2id = listScripts(ctx.db, p.id).find((v) => v.id !== v1.id)!.id;
    ctx.db
      .prepare(
        `INSERT INTO client_feedback (id, project_id, base_version_id, result_version_id, source, source_name, items, status, created_at)
         VALUES ('fb1', ?, ?, ?, 'docx', 'הערות.docx', ?, 'applied', ?)`,
      )
      .run(p.id, v1.id, v2id, JSON.stringify([{ include: true }, { include: true }, { include: false }]), new Date().toISOString());
    // שיפור פנימי על v2 — עוד לא נשלח
    cmd.saveScriptVersion(ctx, p.id, { content: v1.content, parentId: v2id, changeNote: 'ליטוש' });
    const v3id = listScripts(ctx.db, p.id).find((v) => v.id !== v1.id && v.id !== v2id)!.id;

    let t = (await app.inject({ url: `/api/projects/${p.id}/scripts` })).json().clientTrail;
    expect(t.versions[v1.id].clientNo).toBe(1);
    expect(t.versions[v1.id].sends[0]).toMatchObject({ via: 'link', views: 1 });
    expect(t.versions[v1.id].feedback[0]).toMatchObject({ count: 2, resultVersionId: v2id });
    expect(t.versions[v2id].fixOf).toMatchObject({ versionId: v1.id, kind: 'feedback' });
    expect(t.versions[v2id].sends).toHaveLength(0);
    expect(t.versions[v3id].after).toMatchObject({ versionId: v1.id, viaFeedback: true });

    ctx.advance(60);
    // v3 נשלח בוואטסאפ (סימון ידני) ← גרסה 2 אצל הלקוח, נרשם בהיסטוריה
    const m = await app.inject({ method: 'POST', url: `/api/scripts/${v3id}/sent`, payload: { via: 'whatsapp', note: 'לקבוצה' } });
    expect(m.statusCode).toBe(201);
    t = (await app.inject({ url: `/api/projects/${p.id}/scripts` })).json().clientTrail;
    expect(t.versions[v3id]).toMatchObject({ clientNo: 2, after: { versionId: v1.id, viaFeedback: true } });
    expect(t.versions[v1.id].after).toBeNull();
    expect(t.versions[v3id].sends[0]).toMatchObject({ via: 'whatsapp', note: 'לקבוצה' });
    expect(t.events.map((e: { kind: string }) => e.kind)).toEqual(expect.arrayContaining(['sent', 'viewed', 'feedback', 'fixed']));
    expect(ctx.db.prepare("SELECT 1 FROM events WHERE type = 'script.sent_marked'").all()).toHaveLength(1);

    // תאריך בעתיד נדחה; ביטול הסימון מחזיר למצב "טרם נשלח"
    const future = await app.inject({ method: 'POST', url: `/api/scripts/${v3id}/sent`, payload: { at: '2999-01-01' } });
    expect(future.statusCode).toBe(400);
    const del = await app.inject({ method: 'DELETE', url: `/api/scripts/${v3id}/sent/${m.json().id}` });
    expect(del.statusCode).toBe(200);
    t = (await app.inject({ url: `/api/projects/${p.id}/scripts` })).json().clientTrail;
    expect(t.versions[v3id].sends).toHaveLength(0);
    expect(t.versions[v3id].after).toMatchObject({ versionId: v1.id });

    // שליחה כ-Google Docs: הקישור נשמר על הגרסה, מסומן רק בלחיצה, ונספר במספור של הלקוח
    const doc = (url: string) => app.inject({ method: 'POST', url: `/api/scripts/${v2id}/doc-link`, payload: { url } });
    expect((await doc('https://example.com/document/d/abcdef')).statusCode).toBe(400);
    expect((await doc('javascript:alert(1)//docs.google.com/document/')).statusCode).toBe(400);
    const gdoc = 'https://docs.google.com/document/d/abc_DEF-123/edit?usp=sharing';
    expect((await doc(gdoc)).json()).toEqual({ url: gdoc, clientNo: 2 });
    t = (await app.inject({ url: `/api/projects/${p.id}/scripts` })).json().clientTrail;
    expect(t.versions[v2id].sends).toHaveLength(0);
    expect((await app.inject({ method: 'POST', url: `/api/scripts/${v2id}/sent`, payload: { via: 'gdoc' } })).statusCode).toBe(201);
    t = (await app.inject({ url: `/api/projects/${p.id}/scripts` })).json().clientTrail;
    expect(t.versions[v2id]).toMatchObject({ clientNo: 2, sends: [{ via: 'gdoc', url: gdoc }] });
    expect((await app.inject({ url: `/api/scripts/${v3id}/doc-link` })).json()).toEqual({ url: '', clientNo: 3 });
    await app.close();
  });
});
