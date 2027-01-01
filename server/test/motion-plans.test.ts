import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { json, uid } from '../src/db/db.js';
import { getShot } from '../src/db/repo.js';
import { ProviderError } from '../src/providers/types.js';
import { applyEdits, setMotionWait } from '../src/services/motion-plans.js';
import * as cmd from '../src/workflow/commands.js';
import { makeCtx } from './helpers.js';

async function board() {
  const ctx = makeCtx();
  const p = cmd.createProject(ctx, { name: 'בדיקה — לידים', clientName: 'בדיקה' });
  const at = ctx.now().toISOString();
  ctx.db.exec('PRAGMA foreign_keys = OFF');
  const insert = (t: string, v: Record<string, unknown>) => {
    const row: Record<string, unknown> = { ...v };
    for (const c of ctx.db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string; notnull: number; dflt_value: string | null; type: string }>)
      if (c.notnull && c.dflt_value === null && !(c.name in row)) row[c.name] = c.name.endsWith('_at') ? at : c.type === 'INTEGER' ? 1 : c.name === 'id' ? uid() : '{}';
    const k = Object.keys(row);
    ctx.db.prepare(`INSERT INTO ${t} (${k.join(',')}) VALUES (${k.map(() => '?').join(',')})`).run(...(Object.values(row) as never[]));
  };
  const sb = uid();
  insert('storyboards', { id: sb, project_id: p.id, status: 'draft', script_version_id: uid(), version: 1 });
  const ids = [1, 2].map((n) => {
    const id = uid();
    insert('shots', { id, storyboard_id: sb, number: n, approval: 'approved', fields: json({ action: `פעולה ${n}`, animationPrompt: `old ${n}`, durationSec: 2 }) });
    return id;
  });
  const asked: Array<{ name: string; user: string }> = [];
  const answers: Array<() => Promise<unknown>> = [];
  (ctx.providers.text as Record<string, unknown>).claude = {
    isConfigured: () => true,
    json: async (name: string, _s: object, _sys: string, user: string) => {
      asked.push({ name, user });
      return { data: await answers.shift()!() };
    },
  };
  const app = await buildApp(ctx);
  const url = `/api/projects/${p.id}`;
  const call = (method: 'GET' | 'PUT' | 'POST', path: string, payload?: object) => app.inject({ method, url: url + path, payload });
  const get = async () => (await call('GET', '/motion')).json();
  const settle = () => new Promise((r) => setTimeout(r, 20));
  return { ctx, ids, asked, answers, call, get, settle };
}

describe('פרומפטי הנפשה', () => {
  it('תיקון בעברית מעדכן את הפרומפט של השוט, והשוט נשאר מאושר', async () => {
    const b = await board();
    expect((await b.get()).shots[0]).toMatchObject({ summary: 'פעולה 1', prompt: 'old 1' });
    b.answers.push(async () => ({ prompt: 'new 1', changed: ['המצלמה נעה ימינה'] }));
    expect((await b.call('POST', `/motion/${b.ids[0]}/fix`, { summary: 'פעולה 1, מצלמה ימינה' })).json()).toEqual({ updating: true });
    await b.settle();
    expect((await b.get()).shots[0]).toMatchObject({ summary: 'פעולה 1, מצלמה ימינה', prompt: 'new 1', status: 'ready', changed: ['המצלמה נעה ימינה'] });
    expect(b.asked[0]!.user).toContain('פעולה 1, מצלמה ימינה');
    expect(getShot(b.ctx.db, b.ids[0]!)).toMatchObject({ approval: 'approved', animationPrompt: 'new 1', action: 'פעולה 1' });
    expect((await b.get()).shots[1].prompt).toBe('old 2');
  });

  it('תיקון חדש בזמן עדכון מנצח, והתשובה הישנה לא נשמרת', async () => {
    const b = await board();
    let slow!: (v: unknown) => void;
    b.answers.push(() => new Promise((r) => (slow = r)), async () => ({ prompt: 'second', changed: [] }));
    await b.call('POST', `/motion/${b.ids[0]}/fix`, { summary: 'א' });
    await b.call('POST', `/motion/${b.ids[0]}/fix`, { summary: 'ב' });
    await b.settle();
    slow({ prompt: 'first', changed: [] });
    await b.settle();
    expect((await b.get()).shots[0]).toMatchObject({ summary: 'ב', prompt: 'second' });
  });

  it('כישלון שומר את התקציר והפרומפט הישן, ו"נסה שוב" עובד', async () => {
    const b = await board();
    b.answers.push(async () => { throw new Error('נפל'); }, async () => ({ prompt: 'ok', changed: [] }));
    await b.call('POST', `/motion/${b.ids[0]}/fix`, { summary: 'תיקון' });
    await b.settle();
    expect((await b.get()).shots[0]).toMatchObject({ summary: 'תיקון', prompt: 'old 1', status: 'failed', error: 'נפל' });
    await b.call('POST', `/motion/${b.ids[0]}/fix`, { summary: 'תיקון' });
    await b.settle();
    expect((await b.get()).shots[0]).toMatchObject({ prompt: 'ok', status: 'ready' });
  });

  it('Claude במחשב לא מחובר לרגע: ממשיך לבד כשהוא חוזר', async () => {
    const b = await board();
    setMotionWait(5);
    const off = async () => { throw new ProviderError('ממתין', true, 'bridge_offline'); };
    b.answers.push(off, off, off, async () => ({ prompt: 'back', changed: [] }));
    await b.call('POST', `/motion/${b.ids[0]}/fix`, { summary: 'תיקון' });
    await new Promise((r) => setTimeout(r, 120));
    expect((await b.get()).shots[0]).toMatchObject({ prompt: 'back', status: 'ready' });
  });

  it('הסרט המלא: עריכה נקודתית, ושוט שתוקן אחריו מסומן ומועבר', async () => {
    const b = await board();
    b.ctx.advance(1);
    await b.call('PUT', '/motion/film', { summary: 'כל הסרט', prompt: 'SHOT 1: a\nSHOT 2: b', engine: 'Happy Wan', seconds: 45, credits: 180 });
    expect((await b.get()).film).toMatchObject({ stale: [], credits: 180 });
    b.ctx.advance(5);
    b.answers.push(async () => ({ prompt: 'new 2', changed: [] }));
    await b.call('POST', `/motion/${b.ids[1]}/fix`, { summary: 'חדש' });
    await b.settle();
    expect((await b.get()).film.stale).toEqual([2]);
    b.ctx.advance(5);
    b.answers.push(async () => ({ edits: [{ find: 'SHOT 2: b', replace: 'SHOT 2: c' }], changed: ['שוט 2'] }));
    await b.call('POST', '/motion-film/sync');
    await b.settle();
    expect((await b.get()).film).toMatchObject({ prompt: 'SHOT 1: a\nSHOT 2: c', stale: [], status: 'ready' });
  });

  it('התמונה הוחלפה אחרי הפרומפט: השוט והסרט מסומנים, עד תיקון או אישור', async () => {
    const b = await board();
    const pid = getShot(b.ctx.db, b.ids[0]!)!.projectId;
    const pic = (i: number, name: string) => {
      b.ctx.advance(5);
      b.ctx.db.prepare('INSERT INTO assets (id, project_id, filename, stored_path, mime, size, kind, created_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)').run(name, pid, name, name, 'image/png', 'shot_image', b.ctx.now().toISOString());
      b.ctx.db.prepare('UPDATE shots SET preview_asset_id = ? WHERE id = ?').run(name, b.ids[i]!);
      b.ctx.advance(5);
    };
    const flags = async () => { const r = await b.get(); return { shots: r.shots.map((s: { imageChanged: boolean }) => s.imageChanged), film: r.film?.imageChanged }; };
    pic(0, 'a1');
    pic(1, 'b1');
    expect((await flags()).shots).toEqual([false, false]);
    for (const id of b.ids) await b.call('PUT', `/motion/${id}`, { summary: 'ת', prompt: 'p' });
    await b.call('PUT', '/motion/film', { summary: 'כל הסרט', prompt: 'SHOT 1: a' });
    expect(await flags()).toEqual({ shots: [false, false], film: [] });
    pic(0, 'a2');
    pic(1, 'b2');
    expect(await flags()).toEqual({ shots: [true, true], film: [1, 2] });
    // תיקון התקציר מול התמונה החדשה, ואישור בלי שינוי
    b.answers.push(async () => ({ prompt: 'p2', changed: [] }));
    await b.call('POST', `/motion/${b.ids[0]}/fix`, { summary: 'תמונה חדשה' });
    await b.settle();
    await b.call('POST', `/motion/${b.ids[1]}/image-ok`);
    expect(await flags()).toEqual({ shots: [false, false], film: [1, 2] });
    b.answers.push(async () => ({ edits: [{ find: 'a', replace: 'z' }], changed: [] }));
    await b.call('POST', '/motion-film/sync');
    await b.settle();
    expect((await flags()).film).toEqual([2]);
    await b.call('POST', '/motion/film/image-ok');
    expect((await flags()).film).toEqual([]);
    // שורה ישנה בלי רישום: לפי זמן הכתיבה
    b.ctx.db.exec("UPDATE motion_plans SET image_key = ''");
    expect((await flags()).shots[0]).toBe(false);
    pic(0, 'a3');
    expect((await flags()).shots[0]).toBe(true);
  });

  it('קטע שלא נמצא או מופיע פעמיים לא משנה כלום', () => {
    expect(() => applyEdits('a b a', [{ find: 'a', replace: 'x' }])).toThrow();
    expect(() => applyEdits('a b', [{ find: 'z', replace: 'x' }])).toThrow();
    expect(applyEdits('a b', [{ find: 'b', replace: 'c' }])).toBe('a c');
  });

  it('הבחירה מה רץ קודם נשמרת ולא מפעילה כלום', async () => {
    const b = await board();
    await b.call('POST', '/motion-first', { first: 'shots' });
    expect((await b.get()).first).toBe('shots');
    expect((await b.call('POST', '/motion-first', { first: 'x' })).statusCode).toBe(400);
    expect((b.ctx.db.prepare('SELECT COUNT(*) AS n FROM jobs').get() as { n: number }).n).toBe(0);
    expect(b.asked).toHaveLength(0);
  });
});
