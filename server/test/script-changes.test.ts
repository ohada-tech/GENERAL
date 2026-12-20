import { changeBases, changesSummary, scriptChanges, wordDiff, type Scene, type ScriptContent } from '@apos/shared';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { listScripts } from '../src/db/repo.js';
import { drain } from '../src/jobs/worker.js';
import { recordedAt } from '../src/services/client-trail.js';
import * as cmd from '../src/workflow/commands.js';
import { makeCtx, projectWithBrief } from './helpers.js';

const sc = (id: string, narration: string, visualAction = 'נהג במונית בלילה', onScreenText = ''): Scene =>
  ({ id, storyRole: 'other', narration, visualAction, onScreenText, estDurationSec: 5, notes: '' }) as Scene;
const script = (...scenes: Scene[]): ScriptContent => ({ title: 'ט', logline: '', scenes }) as ScriptContent;

describe('What changed in the script', { timeout: 30_000 }, () => {
  it('marks the exact words, per box, and keeps the previous wording', () => {
    const a = script(sc('1', 'אתם נוסעים כל היום', 'נהג מחייך', 'ROLL'), sc('2', 'ובסוף נשאר פחות'));
    const b = script(sc('1', 'אתם נוסעים כל הלילה', 'נהג מחייך', 'ROLL'), sc('2', 'ובסוף נשאר פחות', 'נהג סופר כסף'));
    const c = scriptChanges(a, b);
    expect(c.counts).toEqual({ narration: 1, onScreenText: 0, visualAction: 1, added: 0, removed: 0 });
    expect(Object.keys(c.scenes[0].fields)).toEqual(['narration']);
    expect(c.scenes[0].fields.narration!.before).toBe('אתם נוסעים כל היום');
    expect(c.scenes[0].fields.narration!.afterParts.filter((p) => p.changed).map((p) => p.text.trim())).toEqual(['הלילה']);
    expect(changesSummary(c)).toBe('קריינות 1 · ויזואל 1');
    expect(scriptChanges(a, a).any).toBe(false);
  });

  it('a scene added or removed in the middle does not mark the ones after it', () => {
    const one = sc('1', 'פתיחה על נהג עייף', 'מונית חונה');
    const two = sc('2', 'מכירים את ההרגשה הזאת', 'כביש ריק');
    const three = sc('3', 'הצטרפו עכשיו לשירות', 'לוגו על המסך');
    const extra = sc('x', 'יש דרך אחרת לגמרי לעבוד', 'אפליקציה בטלפון');
    const add = scriptChanges(script(one, two, three), script(one, extra, two, three));
    expect(add.scenes.map((s) => s.status)).toEqual(['same', 'added', 'same', 'same']);
    expect(scriptChanges(script(one, two, three), script(one, three)).scenes.map((s) => s.status)).toEqual(['same', 'removed', 'same']);
  });

  it('word diff rebuilds both texts', () => {
    const d = wordDiff('א ב ג ד', 'א ג ה ד');
    expect(d.beforeParts.map((p) => p.text).join('')).toBe('א ב ג ד');
    expect(d.afterParts.map((p) => p.text).join('')).toBe('א ג ה ד');
  });

  it('keeps the client words on the version the client had, also when a newer draft already exists', async () => {
    expect(recordedAt('שיחה: WhatsApp Ptt 2026-12-13 at 14.45.02.ogg')).toBe('2026-12-13T12:45:02.000Z');
    expect(recordedAt('WhatsApp Ptt 2026-07-13 at 14.45.02.ogg')).toBe('2026-07-13T11:45:02.000Z');
    expect(recordedAt('call.m4a')).toBeNull();
    const ctx = makeCtx();
    const p = projectWithBrief(ctx);
    cmd.completeBrief(ctx, p.id);
    await drain(ctx);
    const v1 = listScripts(ctx.db, p.id)[0];
    const app = await buildApp(ctx);
    ctx.advance(60);
    await app.inject({ method: 'POST', url: `/api/scripts/${v1.id}/share`, payload: {} });
    ctx.advance(60);
    const v2 = cmd.saveScriptVersion(ctx, p.id, { content: v1.content, parentId: v1.id });
    ctx.advance(60);
    await app.inject({ method: 'POST', url: `/api/projects/${p.id}/feedback/import`, payload: { text: 'המשפט הראשון לא ברור לי' } });
    const r = await app.inject({ method: 'POST', url: `/api/scripts/${v1.id}/client-words`, payload: { text: 'הכול ממש יפה', at: '2026-01-02T10:00:00Z', scenes: [0, 99], resultVersionId: v2.id } });
    expect(r.statusCode).toBe(201);
    expect((await app.inject({ method: 'POST', url: `/api/scripts/${v1.id}/client-words`, payload: { text: ' ' } })).statusCode).toBe(400);
    const t = (await app.inject({ url: `/api/projects/${p.id}/scripts` })).json().clientTrail;
    const words = t.versions[v1.id].words;
    expect(words.map((w: { text: string }) => w.text).sort()).toEqual(['הכול ממש יפה', 'המשפט הראשון לא ברור לי'].sort());
    expect(words.find((w: { text: string }) => w.text === 'הכול ממש יפה')).toMatchObject({ at: '2026-01-02T10:00:00.000Z', notes: [{ scenes: [0] }] });
    expect(t.versions[v2.id].words).toEqual([]);
    expect(t.versions[v2.id].fixOf).toMatchObject({ versionId: v1.id });
    await app.close();
  });

  it('compares to what the client last got, also when the version between was deleted or the sent one was edited in place', async () => {
    const ctx = makeCtx();
    const p = projectWithBrief(ctx);
    cmd.completeBrief(ctx, p.id);
    await drain(ctx);
    const v1 = listScripts(ctx.db, p.id)[0];
    const app = await buildApp(ctx);
    const load = async () => (await app.inject({ url: `/api/projects/${p.id}/scripts` })).json();
    ctx.advance(60);
    await app.inject({ method: 'POST', url: `/api/scripts/${v1.id}/share`, payload: {} });
    ctx.advance(60);
    const change = (n: string) => ({ ...v1.content, scenes: v1.content.scenes.map((s, i) => (i ? s : { ...s, narration: n })) });
    const v2 = cmd.saveScriptVersion(ctx, p.id, { content: change('נוסח שני'), parentId: v1.id });
    ctx.advance(60);
    const v3 = cmd.saveScriptVersion(ctx, p.id, { content: change('נוסח שלישי'), parentId: v2.id });
    cmd.deleteScriptVersion(ctx, v2.id);
    let d = await load();
    const of = (id: string) => changeBases(d.versions, d.clientTrail.versions, d.versions.find((v: { id: string }) => v.id === id));
    expect(of(v3.id).sent).toMatchObject({ versionId: v1.id, clientNo: 1 });
    expect(of(v3.id).previous).toMatchObject({ versionId: v1.id });
    expect(of(v1.id)).toEqual({ sent: null, previous: null });

    ctx.advance(60);
    cmd.updateScriptVersion(ctx, v1.id, { content: change('נערך אחרי השליחה') });
    ctx.advance(60);
    cmd.updateScriptVersion(ctx, v1.id, { content: change('נערך שוב') });
    d = await load();
    expect(of(v1.id).sent!.content.scenes[0].narration).toBe(v1.content.scenes[0].narration);
    expect(of(v3.id).sent!.content.scenes[0].narration).toBe(v1.content.scenes[0].narration);
    await app.close();
  });
});
