import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { uid } from '../src/db/db.js';
import { getProject, listScripts } from '../src/db/repo.js';
import { drain } from '../src/jobs/worker.js';
import { listRevisions } from '../src/services/revisions.js';
import * as cmd from '../src/workflow/commands.js';
import { makeCtx, projectWithBrief } from './helpers.js';

type C = ReturnType<typeof makeCtx>;
function addCut(ctx: C, projectId: string, body = 'VIDEO-0123456789') {
  const at = ctx.now().toISOString();
  const assetId = uid();
  const file = path.join(ctx.config.dataDir, `${assetId}.mp4`);
  fs.writeFileSync(file, body);
  ctx.db.prepare('INSERT INTO assets (id, project_id, kind, filename, mime, size, stored_path, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(assetId, projectId, 'final', 'cut.mp4', 'video/mp4', body.length, file, at);
  const id = uid();
  ctx.db
    .prepare("INSERT INTO media (id, project_id, shot_id, kind, version, status, provider, model, prompt, params, asset_id, note, created_at, updated_at) VALUES (?, ?, NULL, 'final', 1, 'ready', 'manual', '', '', '{}', ?, 'הערה פנימית סודית', ?, ?)")
    .run(id, projectId, assetId, at, at);
  return { id, assetId };
}

describe('עמוד לקוח', { timeout: 30_000 }, () => {
  it('מציג רק מה שפורסם, והערות עם זמן נכנסות לסבב התיקונים', async () => {
    const ctx = makeCtx();
    const p = projectWithBrief(ctx);
    cmd.completeBrief(ctx, p.id);
    await drain(ctx);
    const v = listScripts(ctx.db, p.id)[0];
    const cut = addCut(ctx, p.id);
    const app = await buildApp(ctx);
    const pub = (payload: object) => app.inject({ method: 'POST', url: `/api/projects/${p.id}/client-page`, payload });

    expect((await pub({})).statusCode).toBe(400);
    const a = (await pub({ videoMediaId: cut.id })).json();
    expect(a.url).toContain(`/c/${a.token}`);
    const html = await app.inject({ url: `/c/${a.token}` });
    expect(html.statusCode).toBe(200);
    expect(html.headers['x-robots-tag']).toContain('noindex');
    expect(html.headers['content-security-policy']).toContain("default-src 'none'");
    expect(html.body).toContain('<video');
    // הסקריפט בעמוד תקין (תבנית מחרוזת, אז טעות תחביר לא נתפסת בקומפילציה)
    expect(() => new Function(/<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html.body)![1])).not.toThrow();
    expect(html.body).not.toContain('הערה פנימית סודית');
    expect(html.body).not.toContain('data-tab="script"');

    // טייק חדש לא נחשף עד שמפרסמים אותו
    const next = addCut(ctx, p.id, 'NEW');
    expect((await app.inject({ url: `/c/${a.token}/file/${next.assetId}` })).statusCode).toBe(404);
    const part = await app.inject({ url: `/c/${a.token}/file/${cut.assetId}`, headers: { range: 'bytes=0-4' } });
    expect([part.statusCode, part.body]).toEqual([206, 'VIDEO']);

    const notes = (items: object[]) => app.inject({ method: 'POST', url: `/c/${a.token}/notes`, payload: { name: 'דנה', items } });
    expect((await notes([{ text: '  ' }])).statusCode).toBe(400);
    expect((await notes([{ text: 'הלוגו <b>קטן</b>', atSec: 12.4 }, { text: 'מוזיקה שקטה יותר' }])).json()).toEqual({ ok: true, count: 2 });
    await notes([{ text: 'סיום ארוך מדי', atSec: 60 }]);
    const rounds = listRevisions(ctx, p.id);
    expect(rounds).toHaveLength(1);
    expect(rounds[0].items.map((i) => i.text)).toEqual(['0:12: הלוגו <b>קטן</b>', 'כללי: מוזיקה שקטה יותר', '1:00: סיום ארוך מדי']);
    const after = (await app.inject({ url: `/c/${a.token}` })).body;
    expect(after).toContain('הלוגו &lt;b&gt;קטן');
    const alerts = ctx.db.prepare("SELECT title FROM notifications WHERE dedupe_key LIKE 'attention:client-page:%'").all();
    expect(alerts).toHaveLength(2);

    // אישור נרשם פעם אחת, לא מקדם שלב, ומתאפס כשהסרטון מתחלף. הקישור נשאר אותו קישור
    const delivered = getProject(ctx.db, p.id)!.deliveredAt;
    const ok = () => app.inject({ method: 'POST', url: `/c/${a.token}/approve`, payload: { section: 'video' } });
    expect((await ok()).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/c/${a.token}/approve`, payload: { section: 'script' } })).statusCode).toBe(400);
    expect(getProject(ctx.db, p.id)!.deliveredAt).toBe(delivered);
    const b = (await pub({ videoMediaId: cut.id, scriptVersionId: v.id })).json();
    expect(b.token).toBe(a.token);
    expect(b.approvals.video).toBeTruthy();
    const c = (await pub({ videoMediaId: next.id, scriptVersionId: v.id })).json();
    expect(c.approvals.video).toBeUndefined();
    const full = (await app.inject({ url: `/c/${a.token}` })).body;
    expect(full).toContain('data-tab="script"');
    expect(full).toContain(`/s/${c.content.script.shareToken}`);

    // קישור סגור: כלום לא נחשף ואי אפשר לשלוח
    await app.inject({ method: 'POST', url: `/api/projects/${p.id}/client-page/active`, payload: { active: false } });
    expect((await app.inject({ url: `/c/${a.token}` })).statusCode).toBe(410);
    expect((await app.inject({ url: `/c/${a.token}/file/${next.assetId}` })).statusCode).toBe(410);
    expect((await notes([{ text: 'עוד' }])).statusCode).toBe(410);
    expect((await app.inject({ url: `/c/${'x'.repeat(32)}` })).statusCode).toBe(404);
  });

  it('תסריט של פרויקט אחר לא מתפרסם', async () => {
    const ctx = makeCtx();
    const p = projectWithBrief(ctx);
    cmd.completeBrief(ctx, p.id);
    await drain(ctx);
    const other = cmd.createProject(ctx, { name: 'אחר', clientName: 'אחר' });
    const app = await buildApp(ctx);
    const r = await app.inject({ method: 'POST', url: `/api/projects/${other.id}/client-page`, payload: { scriptVersionId: listScripts(ctx.db, p.id)[0].id } });
    expect(r.statusCode).toBe(404);
  });
});
