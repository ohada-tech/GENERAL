import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { getScript, listScripts } from '../src/db/repo.js';
import { drain } from '../src/jobs/worker.js';
import { shareScript } from '../src/services/share.js';
import * as cmd from '../src/workflow/commands.js';
import { makeCtx, projectWithBrief } from './helpers.js';

async function setup() {
  const ctx = makeCtx();
  const p = projectWithBrief(ctx);
  cmd.completeBrief(ctx, p.id);
  await drain(ctx);
  const v = listScripts(ctx.db, p.id)[0];
  const link = shareScript(ctx, v.id);
  const app = await buildApp(ctx);
  const send = (payload: object, token = link.token) => app.inject({ method: 'POST', url: `/s/${token}/edits`, payload });
  const edit = (i: number, value: string, field = 'narration') => ({ i, id: v.content.scenes[i].id, field, value });
  const imports = async () => (await app.inject({ url: `/api/projects/${p.id}/feedback` })).json().imports;
  const alerts = () => ctx.db.prepare("SELECT title, link FROM notifications WHERE dedupe_key LIKE 'attention:client-edit:%' AND read_at IS NULL").all() as any[];
  return { ctx, p, v, link, app, send, edit, imports, alerts };
}

describe('Client edits the script from the shared link', { timeout: 30_000 }, () => {
  it('stores the edits as a proposal: the script itself does not change, and Ohad is alerted once', async () => {
    const { ctx, p, v, link, app, send, edit, imports, alerts } = await setup();
    const page = (await app.inject({ url: `/s/${link.token}` })).body;
    expect(page).toContain('id="ed-open"');
    expect(page).toContain(`data-id="${v.content.scenes[0].id}"`);
    // the internal preview of the same page is read only
    expect((await app.inject({ url: `/api/scripts/${v.id}/html` })).body).not.toContain('id="ed-open"');

    const r = await send({ name: 'מוטי', note: 'להוסיף טלפון בסוף', edits: [edit(0, 'משפט חדש של "הלקוח"'), edit(1, v.content.scenes[1].narration)] });
    expect(r.statusCode).toBe(200);
    expect(r.json().count).toBe(2);
    expect(getScript(ctx.db, v.id)!.content).toEqual(v.content);
    expect(listScripts(ctx.db, p.id)).toHaveLength(1);

    const [imp] = await imports();
    expect(imp).toMatchObject({ source: 'link', status: 'draft', baseVersionId: v.id, sourceName: 'מוטי' });
    expect(imp.items.map((x: any) => x.kind)).toEqual(['edit', 'note']);
    expect(imp.items[0]).toMatchObject({ field: 'narration', scenes: [0], quote: v.content.scenes[0].narration, value: 'משפט חדש של "הלקוח"' });
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0].link).toBe(`/projects/${p.id}/script`);
    await app.close();
  });

  it('a second send joins the same proposal, keeps Ohad\'s decision, and a revert removes the edit', async () => {
    const { ctx, v, app, send, edit, imports, alerts } = await setup();
    await send({ name: 'מוטי', edits: [edit(0, 'א'), edit(1, 'ב')] });
    const first = (await imports())[0];
    first.items[0].myNote = 'לא';
    await app.inject({ method: 'PUT', url: `/api/feedback/${first.id}`, payload: { items: first.items } });
    await send({ name: 'מוטי', edits: [edit(0, 'א'), edit(1, v.content.scenes[1].narration)] });
    await send({ name: 'דנה', edits: [edit(0, 'ג')] });
    const all = await imports();
    expect(all).toHaveLength(1);
    expect(all[0].items.map((x: any) => [x.author, x.value, x.myNote ?? ''])).toEqual([['מוטי', 'א', 'לא'], ['דנה', 'ג', '']]);
    expect(alerts()).toHaveLength(1);

    // while a revision of this proposal is running, a new send opens a new proposal instead of being swallowed
    await app.inject({ method: 'POST', url: `/api/feedback/${first.id}/apply`, payload: {} });
    await send({ name: 'מוטי', edits: [edit(1, 'ד')] });
    expect(await imports()).toHaveLength(2);
    await drain(ctx);
    const after = await imports();
    expect(after.find((x: any) => x.id === first.id).status).toBe('applied');
    expect(after.find((x: any) => x.id !== first.id)).toMatchObject({ status: 'draft' });
    expect(alerts()).toHaveLength(1);
    await app.close();
  });

  it('adopts the wording word for word as a new version; free notes need a revision', async () => {
    const { ctx, p, v, app, send, edit, imports, alerts } = await setup();
    await send({ edits: [edit(0, 'שורה אחת\nשורה שתיים'), edit(1, '', 'onScreenText')], note: 'קצר יותר' });
    const imp = (await imports())[0];
    const adopt = (items: any[]) => app.inject({ method: 'POST', url: `/api/feedback/${imp.id}/adopt`, payload: { items } });
    expect((await adopt(imp.items)).statusCode).toBe(400);
    const r = await adopt(imp.items.map((x: any) => (x.kind === 'note' ? { ...x, include: false } : x)));
    expect(r.statusCode).toBe(200);
    const next = getScript(ctx.db, r.json().resultVersionId)!;
    expect(next.parentId).toBe(v.id);
    expect(next.status).toBe('draft');
    expect(next.changeNote).toContain('נוסח שהלקוח ערך');
    expect(next.content.scenes[0].narration).toBe('שורה אחת\nשורה שתיים');
    expect(next.content.scenes[1].onScreenText).toBe('');
    expect(next.content.scenes.slice(2)).toEqual(v.content.scenes.slice(2));
    expect(getScript(ctx.db, v.id)!.content).toEqual(v.content);
    expect(listScripts(ctx.db, p.id)).toHaveLength(2);
    expect(alerts()).toHaveLength(0);
    expect((await adopt(imp.items)).statusCode).toBe(409);
    await app.close();
  });

  it('is public only for a live link, and rejects empty or unknown input', async () => {
    const { ctx, link, app, send, edit } = await setup();
    ctx.config.auth.password = 'secret-pass';
    expect((await send({ edits: [] })).statusCode).toBe(400);
    expect((await send({ edits: [{ i: 0, id: 'nope', field: 'narration', value: 'x' }] })).statusCode).toBe(409);
    expect((await send({ edits: [{ ...edit(0, 'x'), field: 'notes' }] })).statusCode).toBe(400);
    expect((await send({ edits: [edit(0, 'x')] }, 'not-a-real-token-1234567890')).statusCode).toBe(404);
    ctx.db.prepare('UPDATE share_links SET revoked_at = ? WHERE token = ?').run(new Date().toISOString(), link.token);
    expect((await send({ edits: [edit(0, 'x')] })).statusCode).toBe(410);
    expect(ctx.db.prepare('SELECT COUNT(*) AS n FROM client_feedback').get()).toEqual({ n: 0 });
    await app.close();
  });

  it('client text cannot break out of the page or the script', async () => {
    const { ctx, v, link, app } = await setup();
    const content = structuredClone(v.content);
    content.scenes[0].narration = '"><img src=x onerror=alert(1)></script>';
    ctx.db.prepare('UPDATE script_versions SET content = ? WHERE id = ?').run(JSON.stringify(content), v.id);
    const page = (await app.inject({ url: `/s/${link.token}` })).body;
    expect(page).not.toContain('<img src=x');
    await app.close();
  });
});
