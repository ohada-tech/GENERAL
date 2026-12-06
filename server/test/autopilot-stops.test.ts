import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { GateError } from '../src/context.js';
import * as cmd from '../src/workflow/commands.js';
import { setStopOff, stopAgreement, stopsOff } from '../src/services/autopilot-stops.js';
import { buildPlan, savePreflight } from '../src/services/preflight.js';
import { FULL_BRIEF, makeCtx } from './helpers.js';

type T = ReturnType<typeof makeCtx>;
let seq = 0;

function project(ctx: T) {
  const p = cmd.createProject(ctx, { name: 'Test — clip', clientName: 'Client', settings: { generator: 'higgsfield' } as never });
  cmd.updateBrief(ctx, p.id, { ...FULL_BRIEF, voiceoverNeeded: false } as never);
  return p.id;
}

/** תשובות לתחנה: agreed = 1 הסכים עם ההמלצה, 0 לא הסכים; by = מי ענה; type/stop = כמו שהמנוע רושם (שאלת תחנה = gate עם התחנה) */
function answers(ctx: T, stop: string, list: Array<0 | 1 | null>, by = 'owner', o: { type?: string; stop?: string | null } = {}) {
  const pid = project(ctx);
  const run = `ap-${++seq}`;
  ctx.db.prepare("INSERT INTO autopilot_runs (id, project_id, status, step, policy, started_at, updated_at) VALUES (?, ?, 'done', 'done', '{}', ?, ?)").run(run, pid, ctx.now().toISOString(), ctx.now().toISOString());
  for (const a of list) {
    ctx.advance(60);
    const at = ctx.now().toISOString();
    ctx.db
      .prepare("INSERT INTO autopilot_decisions (id, run_id, project_id, key, gate, stop, type, chosen, by_whom, agreed, asked_at, answered_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'approve', ?, ?, ?, ?)")
      .run(`d-${++seq}`, run, pid, `${stop}:${seq}`, stop, o.stop === undefined ? stop : o.stop, o.type ?? 'gate', by, a, at, at);
  }
}
const of = (ctx: T, stop: string) => stopAgreement(ctx).find((s) => s.stop === stop)!;
function gateErr(fn: () => unknown) {
  try {
    fn();
  } catch (e) {
    if (e instanceof GateError) return { status: e.statusCode, ...(e.data ?? {}) } as Record<string, unknown>;
    throw e;
  }
  throw new Error('ציפינו לשגיאה');
}

describe('מצב צל לתחנות', () => {
  it('סופר רק את 20 התשובות האחרונות של אדם לכל תחנה; "עבר הזמן" ושאלות בלי המלצה לא נספרים', () => {
    const ctx = makeCtx();
    answers(ctx, 'images', [0, 0, 0, 0, 0]); // ישנות — יוצאות מהחלון
    answers(ctx, 'images', Array(20).fill(1));
    answers(ctx, 'images', Array(5).fill(1), 'timeout');
    answers(ctx, 'images', [null, null]);
    expect(of(ctx, 'images')).toMatchObject({ total: 20, agreed: 20, suggest: true, off: false, label: expect.any(String) });
    expect(of(ctx, 'script')).toMatchObject({ total: 0, agreed: 0, suggest: false });
    // הסרטון הסופי לא מופיע בכלל: אי אפשר להוריד אותו
    expect(stopAgreement(ctx).some((s) => s.stop === 'final')).toBe(false);
  });

  it('שאלות תקלה, תשלום, אישור לקוח ומידע באותו שלב, ותשובות של סשן עם הטוקן, לא נספרות בתחנה', () => {
    const ctx = makeCtx();
    // כמו שהמנוע רושם אותן: gate = שם השלב, בלי תחנה
    answers(ctx, 'images', Array(7).fill(1), 'owner', { type: 'ops', stop: null });
    answers(ctx, 'images', Array(7).fill(1), 'owner', { type: 'payment', stop: null });
    answers(ctx, 'images', Array(7).fill(1), 'owner', { type: 'gate', stop: null });
    answers(ctx, 'images', Array(7).fill(1), 'owner', { type: 'info', stop: null });
    answers(ctx, 'images', Array(21).fill(1), 'operator');
    expect(of(ctx, 'images')).toMatchObject({ total: 0, agreed: 0, suggest: false });
    answers(ctx, 'images', Array(3).fill(1));
    expect(of(ctx, 'images')).toMatchObject({ total: 3, agreed: 3, suggest: false });
  });

  it('17 מתוך 20 = אין הצעה; 18 מתוך 20 = הצעה; פחות מ-20 תשובות = אין הצעה', () => {
    const ctx = makeCtx();
    answers(ctx, 'script', [...Array(17).fill(1), 0, 0, 0]);
    expect(of(ctx, 'script')).toMatchObject({ total: 20, agreed: 17, suggest: false });
    answers(ctx, 'look', [...Array(18).fill(1), 0, 0]);
    expect(of(ctx, 'look')).toMatchObject({ total: 20, agreed: 18, suggest: true });
    answers(ctx, 'voice', Array(19).fill(1));
    expect(of(ctx, 'voice')).toMatchObject({ total: 19, suggest: false });
  });

  it('להוריד תחנה: רק הבעלים, רק כשיש הצעה, לא את הסרטון הסופי; להחזיר מותר תמיד; נשמר ב-meta', () => {
    const ctx = makeCtx();
    answers(ctx, 'script', [...Array(17).fill(1), 0, 0, 0]);
    answers(ctx, 'images', [...Array(18).fill(1), 0, 0]);
    expect(gateErr(() => setStopOff(ctx, 'images', true, 'operator'))).toMatchObject({ status: 403, code: 'owner_only' });
    expect(gateErr(() => setStopOff(ctx, 'final', true, 'owner'))).toMatchObject({ status: 400, code: 'stop' });
    expect(gateErr(() => setStopOff(ctx, 'script', true, 'owner'))).toMatchObject({ status: 409, code: 'not_enough' });
    expect(stopsOff(ctx)).toEqual([]);
    const after = setStopOff(ctx, 'images', true, 'owner');
    expect(after.find((s) => s.stop === 'images')).toMatchObject({ off: true, suggest: false });
    expect(stopsOff(ctx)).toEqual(['images']);
    expect(JSON.parse((ctx.db.prepare("SELECT value FROM meta WHERE key = 'autopilot_stops_off'").get() as { value: string }).value)).toEqual(['images']);
    // פעמיים = בלי שינוי
    setStopOff(ctx, 'images', true, 'owner');
    expect(stopsOff(ctx)).toEqual(['images']);
    // גם להחזיר — רק הבעלים
    expect(gateErr(() => setStopOff(ctx, 'images', false, 'operator'))).toMatchObject({ status: 403 });
    setStopOff(ctx, 'images', false, 'owner');
    expect(stopsOff(ctx)).toEqual([]);
    // ערך פגום ב-meta לא מפיל
    ctx.db.prepare("UPDATE meta SET value = '{bad' WHERE key = 'autopilot_stops_off'").run();
    expect(stopsOff(ctx)).toEqual([]);
  });

  it('התוכנית המקדימה לא מציגה תחנה שהורדה, והסרטון הסופי נשאר תמיד', () => {
    const ctx = makeCtx();
    const pid = project(ctx);
    const before = buildPlan(ctx, pid).steps.filter((s) => s.stop).map((s) => s.key);
    expect(before).toContain('images');
    expect(before).toContain('review');
    answers(ctx, 'images', Array(20).fill(1));
    setStopOff(ctx, 'images', true, 'owner');
    const after = buildPlan(ctx, pid).steps.filter((s) => s.stop).map((s) => s.key);
    expect(after).not.toContain('images');
    expect(after).toContain('review');
  });

  it('HTTP: GET מחזיר את מצב הצל, POST מוריד ומחזיר', async () => {
    const ctx = makeCtx();
    const app = await buildApp(ctx);
    answers(ctx, 'images', Array(20).fill(1));
    const g = await app.inject({ url: '/api/autopilot/stops' });
    expect(g.json().stops.find((s: { stop: string }) => s.stop === 'images')).toMatchObject({ suggest: true, agreed: 20, total: 20 });
    const off = await app.inject({ method: 'POST', url: '/api/autopilot/stops/images', payload: { off: true } });
    expect(off.statusCode).toBe(200);
    expect(stopsOff(ctx)).toEqual(['images']);
    const bad = await app.inject({ method: 'POST', url: '/api/autopilot/stops/script', payload: { off: true } });
    expect([bad.statusCode, bad.json().code]).toEqual([409, 'not_enough']);
    await app.inject({ method: 'POST', url: '/api/autopilot/stops/images', payload: { off: false } });
    expect(stopsOff(ctx)).toEqual([]);
    await app.close();
  });
});

describe('השאלות המקדימות: סשן (operator) לא מרחיב הרשאות', () => {
  it('operator לא מעלה תקרה, לא מתיר מודל ולא מוריד שער; מה שלא מרחיב — מותר', () => {
    const ctx = makeCtx();
    const pid = project(ctx);
    savePreflight(ctx, pid, { answers: { budget_route_deadline: 'credits', 'budget_route_deadline.cap': '400', 'budget_route_deadline.models': 'ask' } });
    expect(gateErr(() => savePreflight(ctx, pid, { answers: { 'budget_route_deadline.cap': '2000' } }, 'operator'))).toMatchObject({ status: 403, code: 'owner_only' });
    expect(gateErr(() => savePreflight(ctx, pid, { answers: { 'budget_route_deadline.models': 'allow' } }, 'operator'))).toMatchObject({ status: 403, code: 'owner_only' });
    // להוריד את התקרה מותר
    expect(savePreflight(ctx, pid, { answers: { 'budget_route_deadline.cap': '300' } }, 'operator').policy.capCredits).toBe(300);
    // הבעלים — הכל מותר
    expect(savePreflight(ctx, pid, { answers: { 'budget_route_deadline.cap': '2000' } }, 'owner').policy.capCredits).toBe(2000);
  });
});
