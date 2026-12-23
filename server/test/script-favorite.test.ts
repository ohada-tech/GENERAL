import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { listScripts } from '../src/db/repo.js';
import { drain } from '../src/jobs/worker.js';
import * as cmd from '../src/workflow/commands.js';
import { makeCtx, projectWithBrief } from './helpers.js';

describe('לב אדום על תסריט והיסטוריית ההנחיות', () => {
  it('הלב נשמר ומוסר, בלי לגעת בסטטוס', async () => {
    const ctx = makeCtx();
    const p = projectWithBrief(ctx);
    cmd.completeBrief(ctx, p.id);
    await drain(ctx);
    const v = listScripts(ctx.db, p.id)[0]!;
    expect(v.favorite).toBe(false);
    const app = await buildApp(ctx);
    const on = await app.inject({ method: 'POST', url: `/api/scripts/${v.id}/like`, payload: { liked: true } });
    expect(on.json()).toMatchObject({ id: v.id, favorite: true, status: v.status });
    expect(listScripts(ctx.db, p.id)[0]!.favorite).toBe(true);
    await app.inject({ method: 'POST', url: `/api/scripts/${v.id}/like`, payload: { liked: false } });
    expect(listScripts(ctx.db, p.id)[0]!.favorite).toBe(false);
    expect((await app.inject({ method: 'POST', url: '/api/scripts/none/like', payload: {} })).statusCode).toBe(404);
  });

  it('"הצג הכול" מחזיר את כל ההנחיות, מהחדשה לישנה, עם מספר הגרסה', async () => {
    const ctx = makeCtx();
    const p = projectWithBrief(ctx);
    cmd.completeBrief(ctx, p.id);
    await drain(ctx);
    const v = listScripts(ctx.db, p.id)[0]!;
    cmd.requestScriptImprove(ctx, v.id, 'openai', 'הוק חזק יותר');
    await drain(ctx);
    cmd.requestScriptImprove(ctx, listScripts(ctx.db, p.id)[0]!.id, 'openai', 'סיום קצר יותר');
    await drain(ctx);
    const app = await buildApp(ctx);
    const { notes } = (await app.inject({ method: 'GET', url: `/api/projects/${p.id}/script-notes` })).json();
    expect(notes.map((n: { text: string }) => n.text).sort()).toEqual(['הוק חזק יותר', 'סיום קצר יותר'].sort());
    expect(notes.find((n: { text: string }) => n.text === 'הוק חזק יותר').versionLabel).toBe(v.label);
  });
});
