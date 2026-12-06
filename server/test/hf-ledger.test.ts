import { knownVideoModel, isOwnerOnlyModel } from '@apos/shared';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { autoCtx, GateError, type Ctx } from '../src/context.js';
import { currentStoryboard, listMedia, listScripts, listShots } from '../src/db/repo.js';
import { drain } from '../src/jobs/worker.js';
import { guardSpend, israelDay, reportHfItem, rowFamilies, rowFamily, runItems, spentByFamily, spentCredits, unresolvedItems } from '../src/services/hf-ledger.js';
import * as hf from '../src/services/hf-runs.js';
import { workerBeats } from '../src/services/worker-beats.js';
import * as cmd from '../src/workflow/commands.js';
import * as prod from '../src/workflow/production.js';
import { makeCtx, projectWithBrief, sampleMedia } from './helpers.js';

type T = ReturnType<typeof makeCtx>;
const png = () => sampleMedia().png;

async function ready(ctx: T, settings: Record<string, unknown> = {}) {
  const p = projectWithBrief(ctx);
  cmd.updateProject(ctx, p.id, { settings: { generator: 'higgsfield', hfRoute: 'credits', imageModel: 'nano-banana-pro', ...settings } as never });
  cmd.completeBrief(ctx, p.id);
  await drain(ctx);
  const v = listScripts(ctx.db, p.id)[0];
  cmd.approveScriptInternal(ctx, v.id);
  cmd.recordClientApproval(ctx, v.id, { approvedBy: 'לקוח' });
  await drain(ctx);
  // פרומפט שונה לכל שוט — כמו בסטורי בורד אמיתי, ולפיו העובד מחפש ג'וב שאולי נוצר
  for (const s of listShots(ctx.db, currentStoryboard(ctx.db, p.id)!.id))
    cmd.updateShot(ctx, s.id, { character: '', imagePrompt: `Product hero number ${s.number} on a table`, animationPrompt: `slow push in ${s.number}`, action: 'product', shotType: 'wide', animationModel: 'Kling 3.0', durationSec: 5 });
  for (const s of listShots(ctx.db, currentStoryboard(ctx.db, p.id)!.id)) cmd.setShotApproval(ctx, s.id, 'approved');
  cmd.approveStoryboard(ctx, p.id);
  return { pid: p.id, shots: listShots(ctx.db, currentStoryboard(ctx.db, p.id)!.id) };
}

/** כל השוטים עם תמונה מאושרת — ההנפשה פתוחה */
async function readyToAnimate(ctx: T, shotPatch: (n: number) => Record<string, unknown> = () => ({})) {
  const r = await ready(ctx);
  cmd.reopenStoryboard(ctx, r.pid);
  for (const s of r.shots) cmd.updateShot(ctx, s.id, shotPatch(s.number));
  for (const s of r.shots) cmd.setShotApproval(ctx, s.id, 'approved');
  cmd.approveStoryboard(ctx, r.pid);
  for (const s of r.shots) prod.addExternalMedia(ctx, r.pid, { kind: 'frame', shotId: s.id, data: png(), mime: 'image/png', filename: 'f.png', source: 'higgsfield-unlimited' });
  prod.approveStage(ctx, r.pid, 'images');
  return { ...r, shots: listShots(ctx.db, currentStoryboard(ctx.db, r.pid)!.id) };
}

let seq = 0;
function autopilot(ctx: T, pid: string, policy: Record<string, unknown> = {}, status = 'running') {
  const id = `ap-${++seq}`;
  const at = ctx.now().toISOString();
  ctx.db
    .prepare("INSERT INTO autopilot_runs (id, project_id, status, step, policy, started_at, updated_at) VALUES (?, ?, ?, 'images', ?, ?, ?)")
    .run(id, pid, status, JSON.stringify({ route: 'credits', capCredits: 1000, ...policy }), at, at);
  return { id, auto: autoCtx(ctx, id), set: (s: string) => ctx.db.prepare('UPDATE autopilot_runs SET status = ? WHERE id = ?').run(s, id) };
}

const upload = (ctx: Ctx, pid: string, it: { shotId: string; kind: 'frame' | 'clip' | 'lipsync'; variant?: boolean }, jobId: string | null) =>
  prod.addExternalMedia(ctx, pid, {
    kind: it.kind,
    shotId: it.shotId,
    data: png(),
    mime: it.kind === 'frame' ? 'image/png' : 'video/mp4',
    filename: it.kind === 'frame' ? 'f.png' : 'c.mp4',
    source: 'higgsfield-credits',
    variant: it.variant,
    ...(jobId ? { sourceKey: `hf:${jobId}` } : {}),
  });

/** השגיאה העסקית שהפעולה מחזירה */
function gate(fn: () => unknown) {
  try {
    fn();
  } catch (e) {
    if (e instanceof GateError) return { status: e.statusCode, message: e.message, ...(e.data ?? {}) } as Record<string, unknown> & { status: number; message: string };
    throw e;
  }
  throw new Error('הפעולה הצליחה, ציפינו לשגיאה');
}
const count = (ctx: T, table: string) => (ctx.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const progress = (ctx: T, pid: string) =>
  ctx.db.prepare("SELECT actor, message FROM events WHERE project_id = ? AND type = 'project.progress' ORDER BY rowid DESC").all(pid) as Array<{ actor: string; message: string }>;
const item = (ctx: T, id: string) => hf.getHfRun(ctx, (ctx.db.prepare('SELECT run_id FROM hf_run_items WHERE id = ?').get(id) as { run_id: string }).run_id).items.find((x) => x.id === id)!;

describe('מודל הנפשה ודאי', () => {
  it('שם מוכר מחזיר מודל; שם שהיה נופל בשקט למודל אחר מחזיר null', () => {
    const id = (t: string) => knownVideoModel(t)?.id ?? null;
    expect(['Kling 3.0', 'Kling', 'kling 3.0 pro', 'kling-3.0', 'Kling 2.6'].map(id)).toEqual(Array(5).fill('kling-3.0'));
    expect(['Kling 4', 'kling-4.0', 'kling4_0'].map(id)).toEqual(Array(3).fill('kling-4.0'));
    expect(['Seedance 2.0', 'seedance-2', 'Seedance 1.5 Pro'].map(id)).toEqual(Array(3).fill('seedance-2'));
    expect(['Seedance 2.0 Mini', 'seedance-2-mini'].map(id)).toEqual(Array(2).fill('seedance-2-mini'));
    expect(['Seedance 2.5', 'Seedance 2.5 Draft', 'Seedance 2.0 Fast', 'Kling 2.1', 'Kling O1', 'Kling 3.0 Omni', 'Veo 3', 'Hailuo 2.3', '', 'Kling 3.0 / Seedance 2.0'].map(id)).toEqual(Array(10).fill(null));
    expect([isOwnerOnlyModel('Seedance 2.5'), isOwnerOnlyModel('seedance-2'), isOwnerOnlyModel('kling-3.0')]).toEqual([true, true, false]);
  });
});

describe('הרצה שאוהד לחץ — בדיוק כמו היום', () => {
  it('עובד ישן (בלי שם): אותו תוכן, בלי גבולות, ואותן הודעות', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    const r = hf.requestHfRun(ctx, pid, 'images', 'all');
    expect(progress(ctx, pid)[0]).toEqual({ actor: 'אוהד', message: `▶ הרצה בהיגספילד (קרדיטים): תמונות · ${shots.length} שוטים · ~${shots.length * 2} קרדיטים` });
    const next = hf.nextHfRun(ctx)!;
    expect(next.run).toMatchObject({ id: r.id, status: 'running', maxJobCredits: null, capLeft: null, balanceFloor: null, requestedBy: 'אוהד', autopilotRun: null });
    expect(next.items.map((i) => i.shotId)).toEqual(shots.map((s) => s.id));
    expect(next.items[0]).toMatchObject({ kind: 'frame', job: 'nano_banana_pro', params: { resolution: '2k' }, credits: 2, startImage: null, endImage: null, references: [], feedback: '', variant: false });
    expect(hf.nextHfRun(ctx)).toBeNull();
    hf.reportHfRun(ctx, r.id, { done: 1 });
    expect(hf.reportHfRun(ctx, r.id, { done: shots.length, status: 'done' })).toMatchObject({ status: 'done', done: shots.length });
    expect(progress(ctx, pid)[0]).toEqual({ actor: 'היגספילד', message: `✓ ההרצה בהיגספילד הסתיימה: ${shots.length}/${shots.length} תמונות מחכים לאישור שלך` });
    expect(spentCredits(ctx, { projectId: pid })).toBe(shots.length * 2);
  });

  it('לחיצה של אוהד לא נעצרת בתקרה של הטייס, גם כשהוא רץ', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    autopilot(ctx, pid, { capCredits: 0 });
    expect(hf.requestHfRun(ctx, pid, 'images', 'all')).toMatchObject({ total: shots.length, autopilotRun: null });
  });

  it('שגיאה ברורה = לא נוצר; רשת / זמן / בלי מזהה = אולי נוצר ונספר', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    const r = hf.requestHfRun(ctx, pid, 'images', 'all');
    hf.nextHfRun(ctx);
    // נמסר לעובד שלא מדווח על פריטים: כל מה שנמסר אולי כבר נוצר
    expect(spentCredits(ctx, { projectId: pid })).toBe(shots.length * 2);
    const error = `שוט ${shots[0].number}: prompt rejected by policy · שוט ${shots[1].number}: fetch failed`;
    hf.reportHfRun(ctx, r.id, { done: shots.length - 2, status: 'failed', error });
    expect(progress(ctx, pid)[0].message).toBe(`✗ ההרצה בהיגספילד נכשלה: ${error}`);
    const items = hf.getHfRun(ctx, r.id).items;
    expect(items[0]).toMatchObject({ status: 'failed', error: 'prompt rejected by policy' });
    expect(items[1]).toMatchObject({ status: 'unknown', error: 'fetch failed' });
    expect(spentCredits(ctx, { projectId: pid })).toBe((shots.length - 1) * 2);
  });

  it('הרצה ישנה שנתקעה 40 דקות חוזרת לתור, ויצירה חוזרת נספרת פעמיים', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    const r = hf.requestHfRun(ctx, pid, 'images', 'all');
    hf.nextHfRun(ctx);
    upload(ctx, pid, { shotId: shots[0].id, kind: 'frame' }, null);
    ctx.advance(39 * 60);
    expect(hf.requeueStuckHfRuns(ctx)).toBe(0);
    ctx.advance(2 * 60);
    expect(hf.requeueStuckHfRuns(ctx)).toBe(1);
    const again = hf.nextHfRun(ctx)!;
    expect(again.items.map((i) => i.shotId)).toEqual(shots.slice(1).map((s) => s.id));
    expect(spentCredits(ctx, { projectId: pid })).toBe(2 + (shots.length - 1) * 4);
    hf.reportHfRun(ctx, r.id, { done: shots.length - 1, status: 'done' });
    expect(hf.getHfRun(ctx, r.id).run).toMatchObject({ status: 'done', done: shots.length });
  });

  it('הרצה מלפני היומן (בלי שורות) ממשיכה לעבוד', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    ctx.db.prepare("INSERT INTO hf_runs (id, project_id, stage, scope, status, total, done, credits, error, requested_at, variants) VALUES ('old', ?, 'images', 'all', 'queued', ?, 0, 4, '', ?, 1)").run(pid, shots.length, ctx.now().toISOString());
    expect(hf.nextHfRun(ctx, 'pc')!.items).toHaveLength(shots.length);
    expect(runItems(ctx, 'old')).toHaveLength(shots.length);
  });
});

describe('שומר ההוצאה', () => {
  it('לא חל בלי ctx.auto, וסוגר כשאין הרצת טייס פעילה או שהמדיניות לא מרשה', async () => {
    const ctx = makeCtx();
    const { pid } = await ready(ctx);
    const items = [{ est: 2, model: 'nano-banana-pro' }];
    expect(() => guardSpend(ctx, pid, { items: [{ est: 99999 }], what: 'בדיקה' })).not.toThrow();
    expect(gate(() => guardSpend(autoCtx(ctx, 'אין'), pid, { items, what: 'בדיקה' }))).toMatchObject({ status: 409, code: 'route', est: 2, spent: 0, cap: 0 });
    const ap = autopilot(ctx, pid, { route: 'unlimited' });
    expect(gate(() => guardSpend(ap.auto, pid, { items, what: 'בדיקה' })).code).toBe('route');
    ctx.db.prepare('UPDATE autopilot_runs SET policy = ? WHERE id = ?').run(JSON.stringify({ route: 'credits', capCredits: 10 }), ap.id);
    expect(() => guardSpend(ap.auto, pid, { items, what: 'בדיקה' })).not.toThrow();
    for (const s of ['paused', 'stopped', 'done']) {
      ap.set(s);
      expect(gate(() => guardSpend(ap.auto, pid, { items, what: 'בדיקה' })).code).toBe('route');
    }
    ap.set('waiting');
    expect(() => guardSpend(ap.auto, pid, { items, what: 'בדיקה' })).not.toThrow();
    // מדיניות פגומה = לא מוציאים
    for (const bad of ['', 'null', '{"capCredits":-5,"route":"credits"}', '[]']) {
      ctx.db.prepare('UPDATE autopilot_runs SET policy = ? WHERE id = ?').run(bad, ap.id);
      expect(gate(() => guardSpend(ap.auto, pid, { items, what: 'בדיקה' })).code).toBe('route');
    }
  });

  it('ג׳וב יקר, תקרה, תקרה יומית, מודל שרק אוהד מריץ ועלות לא ידועה — כל אחד בקוד שלו, ושוויון לגבול מותר', async () => {
    const ctx = makeCtx();
    const { pid } = await ready(ctx);
    const ap = autopilot(ctx, pid, { capCredits: 100, maxJobCredits: 60, dailyCredits: 80 });
    const go = (items: Array<{ est: number; model?: string }>) => guardSpend(ap.auto, pid, { items, what: 'הנפשה' });
    expect(() => go([{ est: 60 }, { est: 20 }])).not.toThrow();
    expect(gate(() => go([{ est: 60.5 }]))).toMatchObject({ code: 'job', est: 60.5, spent: 0, cap: 60 });
    expect(gate(() => go([{ est: 60 }, { est: 40.5 }]))).toMatchObject({ code: 'cap', est: 100.5, spent: 0, cap: 100 });
    expect(gate(() => go([{ est: 60 }, { est: 21 }]))).toMatchObject({ code: 'daily', est: 81, spent: 0, cap: 80 });
    // ברירת המחדל: מודל שרק אוהד מריץ מותר (בתוך התקרה של המשפחה); ב-"לשאול" — נעצר בקוד שלו
    expect(() => go([{ est: 5, model: 'seedance-2' }])).not.toThrow();
    ctx.db.prepare('UPDATE autopilot_runs SET policy = ? WHERE id = ?').run(JSON.stringify({ route: 'credits', capCredits: 100, maxJobCredits: 60, dailyCredits: 80, ownerOnlyModels: 'ask' }), ap.id);
    expect(gate(() => go([{ est: 5, model: 'seedance-2' }])).code).toBe('owner_model');
    expect(gate(() => go([{ est: NaN }])).code).toBe('job');
    expect(gate(() => go([{ est: -1 }])).code).toBe('job');
  });

  it('תקרה יומית מתאפסת בחצות של ישראל, והתקרה הכוללת לא', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    const n = shots.length;
    const ap = autopilot(ctx, pid, { capCredits: n * 2 + 2, dailyCredits: 2 });
    ctx.clock.t = Date.parse('2026-01-01T21:30:00Z'); // 23:30 בישראל
    const one = (k: number) => hf.requestHfRun(ap.auto, pid, 'images', 'all', { shotIds: [shots[k].id] });
    const finish = (jobId: string) => {
      const next = hf.nextHfRun(ctx, 'pc')!;
      reportHfItem(ctx, next.run.id, next.items[0].id, { status: 'submitted', providerJobId: jobId, credits: 2 });
      const m = upload(ctx, pid, next.items[0], jobId);
      reportHfItem(ctx, next.run.id, next.items[0].id, { status: 'done', mediaId: m.id });
      hf.reportHfRun(ctx, next.run.id, { status: 'done' });
    };
    one(0);
    finish('j0');
    expect(gate(() => one(1))).toMatchObject({ code: 'daily', spent: 2, cap: 2 });
    ctx.clock.t = Date.parse('2026-01-01T22:05:00Z'); // 00:05 בישראל
    expect(israelDay(ctx.now())).toBe('2026-01-02');
    one(1);
    finish('j1');
    expect(spentCredits(ctx, { projectId: pid, day: '2026-01-01' })).toBe(2);
    expect(spentCredits(ctx, { projectId: pid, day: true })).toBe(2);
    expect(spentCredits(ctx, { projectId: pid })).toBe(4);
  });
});

describe('בקשה של הטייס', () => {
  it('שורה לכל שוט × טייק באותה פעולה, על שם הטייס, והתקציב נשמר בין שלבים ובין הרצות', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx, { hfRoute: 'unlimited' }); // במסלול הטייס קובעת המדיניות, לא הגדרת הפרויקט
    const n = shots.length;
    const ap = autopilot(ctx, pid, { capCredits: n * 4 });
    const r = hf.requestHfRun(ap.auto, pid, 'images', 'all', { variants: 2 });
    expect(r).toMatchObject({ total: n * 2, credits: n * 4, requestedBy: 'טייס אוטומטי', autopilotRun: ap.id });
    expect(progress(ctx, pid)[0].actor).toBe('טייס אוטומטי');
    const items = hf.getHfRun(ctx, r.id).items;
    expect(items.map((i) => `${i.shotId}:${i.variant}`)).toEqual(shots.flatMap((s) => [`${s.id}:1`, `${s.id}:2`]));
    expect(items.every((i) => i.status === 'queued' && i.estCredits === 2 && i.attempts === 0)).toBe(true);
    expect([spentCredits(ctx, { projectId: pid }), spentCredits(ctx, { runId: r.id }), spentCredits(ctx, { runId: ap.id })]).toEqual([n * 4, n * 4, n * 4]);
    // מה שבתור כבר תופס את התקציב
    expect(gate(() => guardSpend(ap.auto, pid, { items: [{ est: 0.5 }], what: 'עוד' }))).toMatchObject({ code: 'cap', spent: n * 4 });
  });

  it('סירוב לא משאיר כלום: בלי הרצה, בלי שורות, בלי אירוע', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    const ap = autopilot(ctx, pid, { capCredits: shots.length * 2 - 1 });
    const events = progress(ctx, pid).length;
    expect(gate(() => hf.requestHfRun(ap.auto, pid, 'images', 'all'))).toMatchObject({ code: 'cap', est: shots.length * 2, spent: 0 });
    expect([count(ctx, 'hf_runs'), count(ctx, 'hf_run_items'), progress(ctx, pid).length - events]).toEqual([0, 0, 0]);
    hf.requestHfRun(ap.auto, pid, 'images', 'pilot');
    expect(gate(() => hf.requestHfRun(ap.auto, pid, 'images', 'pilot')).message).toContain('כבר יש הרצה פעילה');
  });

  it('מודל לא מוכר לא רץ כ-Kling; Seedance — לפי המדיניות; שוט שלא נוצר במודל לא עולה קרדיט', async () => {
    const ctx = makeCtx();
    const models: Record<number, string> = { 1: 'Veo 3.1', 2: 'Seedance 2.0' };
    const { pid, shots } = await readyToAnimate(ctx, (n) => ({ animationModel: models[n] ?? (n === 3 ? 'ידני / אחר' : 'Kling 3.0') }));
    const ap = autopilot(ctx, pid);
    const policy = (p: Record<string, unknown>) => ctx.db.prepare('UPDATE autopilot_runs SET policy = ? WHERE id = ?').run(JSON.stringify({ route: 'credits', capCredits: 1000, ...p }), ap.id);
    // ברירת המחדל "מותר": המודל הלא מוכר (Veo) עוצר את ההרצה בקוד שלו
    expect(gate(() => hf.requestHfRun(ap.auto, pid, 'animation', 'all')).code).toBe('model');
    policy({ ownerOnlyModels: 'ask' });
    expect(gate(() => hf.requestHfRun(ap.auto, pid, 'animation', 'all')).code).toBe('owner_model');
    policy({ ownerOnlyModels: 'replace' });
    const unknown = gate(() => hf.requestHfRun(ap.auto, pid, 'animation', 'all'));
    expect(unknown).toMatchObject({ code: 'model', shots: [{ shotId: shots[0].id, shotNumber: 1, model: 'Veo 3.1' }] });
    expect(count(ctx, 'hf_run_items')).toBe(0);
    // שוטים מפורשים: הידני לא נכנס
    const r = hf.requestHfRun(ap.auto, pid, 'animation', 'all', { shotIds: shots.slice(1).map((s) => s.id) });
    expect(r.total).toBe(shots.length - 2);
    const next = hf.nextHfRun(ctx, 'pc')!;
    expect(next.items.map((i) => i.shotNumber)).not.toContain(3);
    expect(next.items.find((i) => i.shotNumber === 2)).toMatchObject({ job: 'kling3_0' });
    hf.cancelHfRun(ctx, r.id);
    policy({ ownerOnlyModels: 'allow' });
    hf.requestHfRun(ap.auto, pid, 'animation', 'all', { shotIds: [shots[1].id] });
    expect(hf.nextHfRun(ctx, 'pc')!.items[0]).toMatchObject({ job: 'seedance_2_0', credits: 22.5 });
    // ידנית: נשאר כמו היום (נפילה לברירת המחדל, כי אוהד רואה ולוחץ)
    const ctx2 = makeCtx();
    const p2 = await readyToAnimate(ctx2, () => ({ animationModel: 'Veo 3.1' }));
    hf.requestHfRun(ctx2, p2.pid, 'animation', 'all');
    expect(hf.nextHfRun(ctx2, 'pc')!.items[0].job).toBe('kling3_0');
  });

  it('ההערכה היא לפי האורך שבאמת נשלח, ומודל תמונה לא מוכר נעצר', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await readyToAnimate(ctx, (n) => ({ durationSec: n === 1 ? 5.6 : 5 }));
    const ap = autopilot(ctx, pid);
    const r = hf.requestHfRun(ap.auto, pid, 'animation', 'all', { shotIds: [shots[0].id] });
    expect(hf.getHfRun(ctx, r.id).items[0].estCredits).toBe(10.5); // 6 שניות × 8.75/5
    const next = hf.nextHfRun(ctx, 'pc')!;
    expect(next.items[0]).toMatchObject({ params: { duration: 6 }, credits: 10.5 });
    const ctx2 = makeCtx();
    const p2 = await ready(ctx2, { imageModel: 'mystery-model' });
    expect(gate(() => hf.requestHfRun(autopilot(ctx2, p2.pid).auto, p2.pid, 'images', 'all')).code).toBe('model');
  });
});

describe('דיווח על פריט', () => {
  async function running(ctx: T, policy?: Record<string, unknown>) {
    const r = await ready(ctx);
    const ap = policy ? autopilot(ctx, r.pid, policy) : null;
    const run = hf.requestHfRun(ap ? ap.auto : ctx, r.pid, 'images', 'all');
    const next = hf.nextHfRun(ctx, 'pc')!;
    const post = (k: number, body: Record<string, unknown>) => reportHfItem(ctx, run.id, next.items[k].id, body);
    return { ...r, ap, run, next, post };
  }

  it('נשלח: אותו מזהה פעמיים לא משנה כלום, מזהה אחר לא מחליף, ומזהה שתפוס נדחה', async () => {
    const ctx = makeCtx();
    const { post, pid, next } = await running(ctx);
    const before = spentCredits(ctx, { projectId: pid });
    expect(post(0, { status: 'submitted', providerJobId: 'X1' })).toMatchObject({ item: { status: 'submitted', providerJobId: 'X1' }, run: { status: 'running' } });
    post(0, { status: 'submitted', providerJobId: 'X1' });
    expect(spentCredits(ctx, { projectId: pid })).toBe(before);
    expect(gate(() => post(1, { status: 'submitted', providerJobId: 'X1' }))).toMatchObject({ status: 409, code: 'job_taken', itemId: next.items[0].id });
    // ג'וב שני לאותו פריט כבר עולה כסף: נספר פעם אחת, והראשון נשאר
    for (let i = 0; i < 2; i++) expect(gate(() => post(0, { status: 'submitted', providerJobId: 'X2' }))).toMatchObject({ code: 'job_conflict', providerJobId: 'X1' });
    expect(spentCredits(ctx, { projectId: pid })).toBe(before + 2);
    expect(item(ctx, next.items[0].id)).toMatchObject({ status: 'submitted', providerJobId: 'X1', credits: 4 });
    expect(item(ctx, next.items[1].id).status).toBe('queued');
  });

  it('"הסתיים" נסגר רק מול תוצר במערכת', async () => {
    const ctx = makeCtx();
    const { post, pid, shots, next } = await running(ctx);
    post(0, { status: 'submitted', providerJobId: 'X1' });
    expect(post(0, { status: 'done', resultUrl: 'https://cdn/x.png' }).item).toMatchObject({ status: 'submitted', resultUrl: 'https://cdn/x.png' });
    // תוצר של שוט אחר אינו ראיה
    const other = upload(ctx, pid, { shotId: shots[1].id, kind: 'frame' }, 'X9');
    expect(post(0, { status: 'done', mediaId: other.id }).item.status).toBe('submitted');
    const m = upload(ctx, pid, { shotId: shots[0].id, kind: 'frame' }, 'X1');
    expect(post(0, { status: 'done' }).item).toMatchObject({ status: 'done', mediaId: m.id, error: '' });
    expect(hf.getHfRun(ctx, next.run.id).run.done).toBe(1);
    // סגור נשאר סגור, אבל העלות האמיתית נרשמת גם באיחור
    expect(post(0, { status: 'failed', error: 'x', credits: 3 }).item).toMatchObject({ status: 'done', credits: 3 });
    expect(post(0, { status: 'unknown' }).item.status).toBe('done');
  });

  it('לא ידוע: נספר, לא מבטל מזהה קיים; נשלח בלי מזהה = לא ידוע; תקלת רשת אחרי שליחה נשארת פתוחה פעם אחת', async () => {
    const ctx = makeCtx();
    const { post, pid, shots } = await running(ctx);
    const all = shots.length * 2;
    expect(post(0, { status: 'submitted' }).item.status).toBe('unknown');
    expect(post(0, { status: 'submitted', providerJobId: 'X1' }).item.status).toBe('submitted');
    expect(post(0, { status: 'unknown' }).item).toMatchObject({ status: 'submitted', providerJobId: 'X1' });
    expect(post(0, { status: 'failed', error: 'poll timeout' }).item.status).toBe('submitted');
    expect(spentCredits(ctx, { projectId: pid })).toBe(all);
    expect(post(1, { status: 'unknown' }).item.status).toBe('unknown');
    expect(post(1, { status: 'failed', error: 'לא נמצא בהיגספילד' }).item.status).toBe('failed');
    expect(spentCredits(ctx, { projectId: pid })).toBe(all - 2);
    // כישלון שהספק כן חייב עליו נספר; בלי עלות — לא
    post(2, { status: 'submitted', providerJobId: 'X3', credits: 2 });
    post(2, { status: 'failed', error: 'model error', credits: 2 });
    expect(spentCredits(ctx, { projectId: pid })).toBe(all - 2);
    expect(post(2, { status: 'failed', error: 'model error' }).item).toMatchObject({ status: 'failed', credits: null });
    expect(spentCredits(ctx, { projectId: pid })).toBe(all - 4);
    expect(gate(() => post(1, { status: 'bogus' })).status).toBe(400);
    expect(gate(() => reportHfItem(ctx, 'אין', 'אין', { status: 'done' })).status).toBe(404);
  });

  it('אחרי ביטול: מה שלא נמסר לא ייווצר, מה שנמסר אולי נוצר, ועובדה שמגיעה באיחור נרשמת', async () => {
    const ctx = makeCtx();
    const { post, pid, run, next, shots } = await running(ctx, {});
    post(0, { status: 'submitted', providerJobId: 'X1' });
    cmd.setPipelineState(ctx, pid, 'stop'); // ביטול ב-SQL, כמו כפתור העצירה
    expect(hf.getHfRun(ctx, run.id).run).toMatchObject({ status: 'cancelled', capLeft: 0 });
    // נמסרו לעובד: כולם אולי נוצרו
    expect(spentCredits(ctx, { projectId: pid })).toBe(shots.length * 2);
    expect(post(1, { status: 'submitted', providerJobId: 'X2' })).toMatchObject({ item: { status: 'submitted' }, run: { status: 'cancelled', capLeft: 0 } });
    const events = progress(ctx, pid).length;
    hf.reportHfRun(ctx, run.id, { status: 'failed', items: next.items.slice(2).map((i) => ({ id: i.id, status: 'failed', error: 'לא נוצר' })) });
    expect(hf.getHfRun(ctx, run.id).run.status).toBe('cancelled');
    expect(progress(ctx, pid).length).toBe(events);
    expect(spentCredits(ctx, { projectId: pid })).toBe(4);
    // הרצה שבוטלה לפני שנמסרה: שום דבר לא נספר
    cmd.setPipelineState(ctx, pid, 'resume');
    const ctx2 = makeCtx();
    const p2 = await ready(ctx2);
    const r2 = hf.requestHfRun(ctx2, p2.pid, 'images', 'all');
    hf.cancelHfRun(ctx2, r2.id);
    expect(spentCredits(ctx2, { projectId: p2.pid })).toBe(0);
    expect(hf.getHfRun(ctx2, r2.id).items.every((i) => i.status === 'failed')).toBe(true);
    expect(hf.cancelHfRun(ctx2, r2.id).status).toBe('cancelled');
  });

  it('כוונה ליצור: השרת מסרב כשההרצה לא פעילה, לא שלך, הפריט כבר נשלח, או שהמחיר בפועל לא נכנס', async () => {
    const ctx = makeCtx();
    const { post, run, next, shots, ap } = await running(ctx, { capCredits: 100, maxJobCredits: 50 });
    const intent = (k: number, o: Record<string, unknown> = {}) => post(k, { status: 'unknown', intent: true, claim: next.run.requeued, ...o });
    expect(intent(0).item.status).toBe('unknown');
    expect(intent(0, { credits: 3 }).item.estCredits).toBe(3);
    expect(gate(() => intent(1, { credits: 51 }))).toMatchObject({ code: 'job' });
    // מחיר שעלה: כל מה שאולי בדרך נספר, וכשלא נכנס — סירוב לפני שהכסף יוצא
    const n = shots.length;
    const room = 100 - (n - 2) * 2 - 3;
    ctx.db.prepare("UPDATE hf_run_items SET status = 'unknown' WHERE run_id = ?").run(run.id);
    ctx.db.prepare('UPDATE autopilot_runs SET policy = ? WHERE id = ?').run(JSON.stringify({ route: 'credits', capCredits: 100, maxJobCredits: 2000 }), ap!.id);
    expect(gate(() => intent(1, { credits: room + 1 }))).toMatchObject({ code: 'cap' });
    expect(intent(1, { credits: room }).item.estCredits).toBe(room);
    post(1, { status: 'submitted', providerJobId: 'X1', credits: 2 });
    expect(gate(() => intent(1))).toMatchObject({ code: 'already_submitted', providerJobId: 'X1' });
    expect(gate(() => intent(2, { claim: next.run.requeued + 5 })).code).toBe('stale_claim');
    ap!.set('paused');
    expect(gate(() => intent(2)).code).toBe('cap');
    ap!.set('running');
    hf.cancelHfRun(ctx, run.id);
    expect(gate(() => intent(2)).code).toBe('run_cancelled');
  });

  it('העלות בפועל עברה את התקרה: ההרצה נעצרת בהודעה ברורה ולא נוצר עוד כלום', async () => {
    const ctx = makeCtx();
    const { post, run, pid, shots } = await running(ctx, { capCredits: 0 + 40 });
    expect(post(0, { status: 'submitted', providerJobId: 'X1', credits: 39 }).run.capLeft).toBe(1);
    const out = post(1, { status: 'submitted', providerJobId: 'X2', credits: 39 });
    expect(out.run).toMatchObject({ status: 'cancelled', capLeft: 0 });
    expect(hf.getHfRun(ctx, run.id).run.error).toContain('מעל התקרה של 40');
    expect(progress(ctx, pid)[0].message).toContain('נעצר');
    expect(hf.getHfRun(ctx, run.id).items.filter((i) => i.status === 'queued')).toHaveLength(0);
    expect(shots.length).toBeGreaterThan(2);
  });
});

describe('חכירה, מסירה מחדש וסיום', () => {
  it('10 דקות בלי סימן חיים ← חוזרת לתור; במסירה מחדש: מה שנשלח — למעקב, מה שלא דווח — לחיפוש, מה שהועלה — נסגר', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    const r = hf.requestHfRun(ctx, pid, 'images', 'all');
    const first = hf.nextHfRun(ctx, 'pc')!;
    const handedAt = ctx.now().toISOString();
    reportHfItem(ctx, r.id, first.items[0].id, { status: 'submitted', providerJobId: 'X1' });
    reportHfItem(ctx, r.id, first.items[1].id, { status: 'submitted', providerJobId: 'X2' });
    const m = upload(ctx, pid, first.items[1], 'X2'); // עלה, אבל הדיווח אבד
    ctx.advance(9 * 60);
    expect(hf.requeueStuckHfRuns(ctx)).toBe(0);
    hf.reportHfRun(ctx, r.id, {}); // סימן חיים
    ctx.advance(9 * 60);
    expect(hf.requeueStuckHfRuns(ctx)).toBe(0);
    ctx.advance(2 * 60);
    expect(hf.requeueStuckHfRuns(ctx)).toBe(1);
    expect(hf.getHfRun(ctx, r.id).run).toMatchObject({ status: 'queued', requeued: 1 });
    const again = hf.nextHfRun(ctx, 'pc')!;
    expect(again.run.requeued).toBe(1);
    expect(again.items.map((i) => i.shotId)).toEqual(shots.filter((s) => s.id !== shots[1].id).map((s) => s.id));
    expect(again.items[0]).toMatchObject({ status: 'submitted', providerJobId: 'X1', attempts: 2 });
    expect(again.items[1]).toMatchObject({ status: 'unknown', providerJobId: null, attempts: 2, since: handedAt });
    expect(item(ctx, first.items[1].id)).toMatchObject({ status: 'done', mediaId: m.id });
    // התוצר של הדיווח שאבד נסגר גם כשמזהה הג'וב עצמו לא דווח מעולם
    const lost = upload(ctx, pid, again.items[1], 'X77');
    ctx.advance(11 * 60);
    hf.requeueStuckHfRuns(ctx);
    const third = hf.nextHfRun(ctx, 'pc')!;
    expect(item(ctx, again.items[1].id)).toMatchObject({ status: 'done', mediaId: lost.id, providerJobId: 'X77' });
    expect(third.items.find((i) => i.id === again.items[2]?.id)?.since ?? handedAt).toBe(handedAt);
    // פעם שלישית: נכשלת בהודעה ברורה, ומה שנשלח נשאר רשום ונספר
    ctx.advance(11 * 60);
    hf.requeueStuckHfRuns(ctx);
    expect(hf.getHfRun(ctx, r.id).run).toMatchObject({ status: 'failed' });
    expect(progress(ctx, pid)[0].message).toMatch(/^✗ ההרצה בהיגספילד נכשלה: העובד במחשב הפסיק לדווח/);
    expect(item(ctx, first.items[0].id).status).toBe('submitted');
    // העובד חזר באיחור ומסיים — מתקבל
    const m1 = upload(ctx, pid, first.items[0], 'X1');
    reportHfItem(ctx, r.id, first.items[0].id, { status: 'done', mediaId: m1.id });
    expect(hf.reportHfRun(ctx, r.id, { status: 'done' })).toMatchObject({ status: 'done', done: 3 });
  });

  it('עובד שחזר לפני שמישהו לקח את ההרצה ממשיך; אחרי שנלקחה — אישור ליצור ממנו כבר לא תקף', async () => {
    const ctx = makeCtx();
    const { pid } = await ready(ctx);
    const r = hf.requestHfRun(ctx, pid, 'images', 'all');
    const a = hf.nextHfRun(ctx, 'a')!;
    ctx.advance(11 * 60);
    hf.requeueStuckHfRuns(ctx);
    expect(reportHfItem(ctx, r.id, a.items[0].id, { status: 'unknown', intent: true, claim: a.run.requeued }).run).toMatchObject({ status: 'running', requeued: 0 });
    ctx.advance(11 * 60);
    hf.requeueStuckHfRuns(ctx);
    const b = hf.nextHfRun(ctx, 'b')!;
    expect(b.items[0].status).toBe('unknown');
    expect(gate(() => reportHfItem(ctx, r.id, a.items[1].id, { status: 'unknown', intent: true, claim: a.run.requeued })).code).toBe('stale_claim');
    // אבל עובדה מהעובד הישן (כבר נוצר) חייבת להירשם
    expect(reportHfItem(ctx, r.id, a.items[1].id, { status: 'submitted', providerJobId: 'XA', claim: a.run.requeued }).item.providerJobId).toBe('XA');
    expect(gate(() => reportHfItem(ctx, r.id, b.items[1].id, { status: 'unknown', intent: true, claim: b.run.requeued }))).toMatchObject({ code: 'already_submitted', providerJobId: 'XA' });
  });

  it('סיום שנשלח שוב נרשם פעם אחת; "הסתיים" בלי אף תוצר הוא כישלון; חלקי נסגר עם מה שיש', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    const r = hf.requestHfRun(ctx, pid, 'images', 'all');
    const next = hf.nextHfRun(ctx, 'pc')!;
    reportHfItem(ctx, r.id, next.items[0].id, { status: 'submitted', providerJobId: 'X1' });
    const before = progress(ctx, pid).length;
    expect(hf.reportHfRun(ctx, r.id, { done: 5, status: 'done' })).toMatchObject({ status: 'failed', done: 0, error: 'אף תוצר לא הגיע למערכת' });
    hf.reportHfRun(ctx, r.id, { done: 5, status: 'failed' });
    expect(progress(ctx, pid).length).toBe(before + 1);
    const items = hf.getHfRun(ctx, r.id).items;
    expect(items.map((i) => i.status)).toEqual(['submitted', ...Array(shots.length - 1).fill('unknown')]);
  });

  it('שוט שקיבל תוצר בדרך אחרת או נמחק לא נוצר, והרצה שלא נשאר בה כלום נסגרת בלי לחסום את הבאה בתור', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    const r = hf.requestHfRun(ctx, pid, 'images', 'all');
    upload(ctx, pid, { shotId: shots[0].id, kind: 'frame' }, null);
    const other = await ready(ctx);
    const r2 = hf.requestHfRun(ctx, other.pid, 'images', 'pilot');
    const next = hf.nextHfRun(ctx, 'pc')!;
    expect(next.items.map((i) => i.shotId)).toEqual(shots.slice(1).map((s) => s.id));
    expect(hf.getHfRun(ctx, r.id).items[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('כבר לא מחכה') });
    hf.cancelHfRun(ctx, r.id);
    for (const s of other.shots) upload(ctx, other.pid, { shotId: s.id, kind: 'frame' }, null);
    const r3 = hf.requestHfRun(ctx, pid, 'images', 'pilot');
    expect(hf.nextHfRun(ctx, 'pc')!.run.id).toBe(r3.id);
    expect(hf.getHfRun(ctx, r2.id).run.status).toBe('cancelled');
  });

  it('הרצה פגומה לא תוקעת את התור', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    ctx.db.prepare("INSERT INTO hf_runs (id, project_id, stage, scope, status, total, done, credits, error, requested_at, variants, shot_ids) VALUES ('bad', ?, 'images', 'all', 'queued', 1, 0, 2, '', '2025-01-01', 1, '{not json')").run(pid);
    const other = await ready(ctx);
    const r = hf.requestHfRun(ctx, other.pid, 'images', 'pilot');
    expect(hf.nextHfRun(ctx, 'pc')!.run.id).toBe(r.id);
    expect(hf.getHfRun(ctx, 'bad').run.status).toBe('failed');
    expect(shots.length).toBeGreaterThan(0);
  });

  it('מושהה / נעצר / הטייס לא רץ ← לא נמסר; הרצה של הטייס לא נמסרת לעובד ישן', async () => {
    const ctx = makeCtx();
    const { pid } = await ready(ctx);
    const ap = autopilot(ctx, pid);
    const r = hf.requestHfRun(ap.auto, pid, 'images', 'pilot');
    expect(hf.nextHfRun(ctx)).toBeNull();
    expect(hf.nextHfRun(ctx, 'old-worker')).toBeNull();
    for (const s of ['paused', 'stopped', 'done']) {
      ap.set(s);
      expect(hf.nextHfRun(ctx, 'pc')).toBeNull();
    }
    ap.set('waiting');
    cmd.setPipelineState(ctx, pid, 'pause');
    expect(hf.nextHfRun(ctx, 'pc')).toBeNull();
    cmd.setPipelineState(ctx, pid, 'resume');
    const next = hf.nextHfRun(ctx, 'pc')!;
    // הרצת תמונות: מה שנשאר מוגבל גם בתקרה של משפחת התמונות (150), לא רק בתקרה הכוללת (1000)
    expect(next.run).toMatchObject({ id: r.id, maxJobCredits: 100, capLeft: 150, balanceFloor: 1000 });
    ctx.db.prepare("INSERT INTO meta (key, value) VALUES ('hf_balance_floor', '250')").run();
    ap.set('paused');
    // הושהה באמצע: ההרצה נשארת אצל העובד, אבל אסור ליצור עוד
    expect(hf.getHfRun(ctx, r.id).run).toMatchObject({ status: 'running', capLeft: 0, balanceFloor: 250 });
  });

  it('שוט שהתייקר או עבר למודל אחר אחרי האישור לא נוצר במחיר החדש', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await readyToAnimate(ctx);
    const ap = autopilot(ctx, pid);
    const r = hf.requestHfRun(ap.auto, pid, 'animation', 'all');
    const set = (id: string, patch: Record<string, unknown>) => ctx.db.prepare('UPDATE shots SET fields = json_patch(fields, ?) WHERE id = ?').run(JSON.stringify(patch), id);
    set(shots[0].id, { durationSec: 10 });
    set(shots[1].id, { animationModel: 'Seedance 2.0' });
    const next = hf.nextHfRun(ctx, 'pc')!;
    expect(next.items.map((i) => i.shotId)).toEqual(shots.slice(2).map((s) => s.id));
    const items = hf.getHfRun(ctx, r.id).items;
    expect(items[0]).toMatchObject({ status: 'failed', error: 'השוט השתנה מאז שאושרה העלות' });
    // ברירת המחדל "מותר": Seedance לא נעצר כמודל של הבעלים, אבל המשפחה השתנתה (Kling ← Seedance) מאז האישור
    expect(items[1]).toMatchObject({ status: 'failed' });
    expect(items[1].error).toMatch(/המודל של השוט השתנה/);
  });

  it('שוט שעבר ממשפחה למשפחה (Kling ↔ Seedance) לא נמסר, גם כשהוא זול יותר: התקרה של המשפחה החדשה לא נבדקה', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await readyToAnimate(ctx);
    const ap = autopilot(ctx, pid);
    const r = hf.requestHfRun(ap.auto, pid, 'animation', 'all');
    const set = (id: string, patch: Record<string, unknown>) => ctx.db.prepare('UPDATE shots SET fields = json_patch(fields, ?) WHERE id = ?').run(JSON.stringify(patch), id);
    set(shots[0].id, { animationModel: 'Seedance 2.0 Mini' });
    const next = hf.nextHfRun(ctx, 'pc')!;
    expect(next.items.map((i) => i.shotId)).toEqual(shots.slice(1).map((s) => s.id));
    expect(next.items.every((i) => !/seedance/i.test(i.job))).toBe(true);
    expect(hf.getHfRun(ctx, r.id).items[0]).toMatchObject({ status: 'failed' });
    expect(hf.getHfRun(ctx, r.id).items[0].error).toMatch(/המודל של השוט השתנה/);
    expect(spentByFamily(ctx, pid).seedance).toBe(0);
  });

  it('ההפך: שוט Seedance שעבר ל-Kling לא נמסר בהרצה של הטייס', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await readyToAnimate(ctx, () => ({ animationModel: 'Seedance 2.0' }));
    const ap = autopilot(ctx, pid);
    const r = hf.requestHfRun(ap.auto, pid, 'animation', 'all');
    expect(spentByFamily(ctx, pid).kling).toBe(0);
    ctx.db.prepare('UPDATE shots SET fields = json_patch(fields, ?) WHERE id = ?').run(JSON.stringify({ animationModel: 'Kling 3.0' }), shots[0].id);
    const next = hf.nextHfRun(ctx, 'pc')!;
    expect(next.items.map((i) => i.shotId)).toEqual(shots.slice(1).map((s) => s.id));
    expect(hf.getHfRun(ctx, r.id).items[0].error).toMatch(/המודל של השוט השתנה/);
    expect(spentByFamily(ctx, pid).kling).toBe(0);
  });

  it('הרצה שאוהד לחץ עליה: היומן נרשם לפי המודל שנמסר בפועל', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await readyToAnimate(ctx);
    hf.requestHfRun(ctx, pid, 'animation', 'all');
    ctx.db.prepare('UPDATE shots SET fields = json_patch(fields, ?) WHERE id = ?').run(JSON.stringify({ animationModel: 'Seedance 2.0 Mini' }), shots[0].id);
    const next = hf.nextHfRun(ctx, 'pc')!;
    expect(next.items.find((i) => i.shotId === shots[0].id)!.job).toMatch(/seedance/i);
    expect(spentByFamily(ctx, pid).seedance).toBeGreaterThan(0);
  });
});

describe('ניסיון חוזר לא יוצר שוב', () => {
  it('לחיצה חוזרת אחרי כישלון ממשיכה את הג׳וב שכבר נשלח, ולא פותחת חדש', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    const r1 = hf.requestHfRun(ctx, pid, 'images', 'all');
    const first = hf.nextHfRun(ctx, 'pc')!;
    reportHfItem(ctx, r1.id, first.items[0].id, { status: 'submitted', providerJobId: 'X1', credits: 2 });
    hf.reportHfRun(ctx, r1.id, { status: 'failed', error: 'upload failed' });
    const spent = spentCredits(ctx, { projectId: pid });
    ctx.advance(3600);
    const r2 = hf.requestHfRun(ctx, pid, 'images', 'all');
    expect(hf.getHfRun(ctx, r2.id).items).toHaveLength(shots.length);
    expect(hf.getHfRun(ctx, r1.id).items).toHaveLength(0); // עברו להרצה החדשה, לא שוכפלו
    expect(count(ctx, 'hf_run_items')).toBe(shots.length);
    expect(spentCredits(ctx, { projectId: pid })).toBe(spent);
    const next = hf.nextHfRun(ctx, 'pc')!;
    expect(next.items[0]).toMatchObject({ id: first.items[0].id, status: 'submitted', providerJobId: 'X1' });
    expect(next.items.slice(1).every((i) => i.status === 'unknown')).toBe(true);
    // דיווח שמגיע על הכתובת של ההרצה הישנה עדיין נרשם על הפריט שעבר
    const m = upload(ctx, pid, first.items[0], 'X1');
    expect(reportHfItem(ctx, r1.id, first.items[0].id, { status: 'done', mediaId: m.id }).item).toMatchObject({ status: 'done', runId: r2.id });
  });

  it('תקציב: פריט שעובר להרצה חדשה לא נספר פעמיים ולא נדחה בגלל עצמו', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    const ap = autopilot(ctx, pid, { capCredits: shots.length * 2 });
    const r1 = hf.requestHfRun(ap.auto, pid, 'images', 'all');
    hf.nextHfRun(ctx, 'pc');
    hf.reportHfRun(ctx, r1.id, { status: 'failed', error: 'crash' });
    expect(spentCredits(ctx, { projectId: pid })).toBe(shots.length * 2);
    const r2 = hf.requestHfRun(ap.auto, pid, 'images', 'all');
    expect(hf.nextHfRun(ctx, 'pc')!.run).toMatchObject({ id: r2.id, capLeft: shots.length * 2 });
    expect(spentCredits(ctx, { projectId: pid })).toBe(shots.length * 2);
  });

  it('השוט השתנה או נתבקש תיקון אחר ← זו בקשה חדשה: פריט חדש, והישן ממשיך להיספר', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    const r1 = hf.requestHfRun(ctx, pid, 'images', 'pilot');
    const first = hf.nextHfRun(ctx, 'pc')!;
    reportHfItem(ctx, r1.id, first.items[0].id, { status: 'submitted', providerJobId: 'X1' });
    hf.reportHfRun(ctx, r1.id, { status: 'failed', error: 'x' });
    ctx.advance(60);
    cmd.reopenStoryboard(ctx, pid);
    cmd.updateShot(ctx, shots[0].id, { imagePrompt: 'A completely different frame' });
    cmd.setShotApproval(ctx, shots[0].id, 'approved');
    cmd.approveStoryboard(ctx, pid);
    const r2 = hf.requestHfRun(ctx, pid, 'images', 'pilot');
    expect(hf.getHfRun(ctx, r2.id).items[0]).toMatchObject({ status: 'queued', providerJobId: null });
    expect(spentCredits(ctx, { projectId: pid })).toBe(4);
    expect(unresolvedItems(ctx, pid, 'frame').get(shots[0].id)).toHaveLength(1);
    const next = hf.nextHfRun(ctx, 'pc')!;
    expect(next.items[0]).toMatchObject({ status: 'queued', prompt: expect.stringContaining('completely different') });
  });

  it('תוצר שהגיע בין ההרצות סוגר את הפריט — אין מה להמשיך', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    const r1 = hf.requestHfRun(ctx, pid, 'images', 'all');
    const first = hf.nextHfRun(ctx, 'pc')!;
    reportHfItem(ctx, r1.id, first.items[0].id, { status: 'submitted', providerJobId: 'X1' });
    hf.reportHfRun(ctx, r1.id, { status: 'failed', error: 'x' });
    const m = upload(ctx, pid, first.items[0], 'X1');
    const r2 = hf.requestHfRun(ctx, pid, 'images', 'all');
    expect(r2.total).toBe(shots.length - 1);
    expect(item(ctx, first.items[0].id)).toMatchObject({ status: 'done', mediaId: m.id, runId: r1.id });
  });

  it('וריאציות: כל טייק הוא פריט משלו, והעלאה אחת לא סוגרת שניים', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    const r = hf.requestHfRun(ctx, pid, 'images', 'all', { shotIds: [shots[0].id], variants: 3 });
    const next = hf.nextHfRun(ctx, 'pc')!;
    expect(next.items.map((i) => [i.variantNo, i.variant])).toEqual([[1, true], [2, true], [3, true]]);
    for (let k = 0; k < 2; k++) {
      reportHfItem(ctx, r.id, next.items[k].id, { status: 'submitted', providerJobId: `V${k}` });
      upload(ctx, pid, next.items[k], `V${k}`);
      reportHfItem(ctx, r.id, next.items[k].id, { status: 'done' });
    }
    expect(reportHfItem(ctx, r.id, next.items[2].id, { status: 'done' }).item.status).toBe('unknown');
    expect(hf.reportHfRun(ctx, r.id, { status: 'done' })).toMatchObject({ done: 2, total: 3, status: 'done' });
  });
});

/* ---------- סימולציה: רשת שנופלת, עובד שקורס, חכירות, ביטולים, השהיות ולחיצות חוזרות ---------- */

function mulberry(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface FakeJob {
  id: string;
  shotId: string;
  itemId: string;
  prompt: string;
  job: string;
  at: number;
  price: number;
  state: 'running' | 'done' | 'failed';
  readyAt: number;
}

/** היגספילד מזויף: כל יצירה עולה כסף ברגע שהיא קורית, וג'וב שנכשל מוחזר */
class FakeHiggsfield {
  jobs: FakeJob[] = [];
  constructor(private ctx: T, private rnd: () => number, private o: { failRate: number; price: () => number }) {}
  cost() {
    return this.o.price();
  }
  create(it: { id: string; shotId: string; prompt: string; job: string }, price: number) {
    const j: FakeJob = { id: `hf-${this.jobs.length + 1}`, shotId: it.shotId, itemId: it.id, prompt: it.prompt, job: it.job, at: this.ctx.clock.t, price, state: 'running', readyAt: this.ctx.clock.t + this.rnd() * 240_000 };
    this.jobs.push(j);
    return j.id;
  }
  list(since: string) {
    return this.jobs.filter((j) => j.at >= Date.parse(since));
  }
  poll(id: string) {
    const j = this.jobs.find((x) => x.id === id)!;
    if (j.state === 'running' && this.ctx.clock.t >= j.readyAt) j.state = this.rnd() < this.o.failRate ? 'failed' : 'done';
    return j.state;
  }
  charged() {
    return Math.round(this.jobs.filter((j) => j.state !== 'failed').reduce((a, j) => a + j.price, 0) * 100) / 100;
  }
}

class Net extends Error {}
type Next = NonNullable<ReturnType<typeof hf.nextHfRun>>;

/** עובד לפי החוזה. intent = גם מבקש אישור מהשרת לפני כל יצירה (ואז מותרים שני עובדים ועובד שנתקע וחוזר) */
class FakeWorker {
  flows: Array<Generator<void, void>> = [];
  capLeft: number | null;
  status: string;
  inflight = 0;
  constructor(private s: Sim, public next: Next, private intent: boolean) {
    this.capLeft = next.run.capLeft;
    this.status = next.run.status;
    this.flows = next.items.map((it) => this.flow(it));
  }
  private *post(it: Next['items'][number], body: Record<string, unknown>): Generator<void, ReturnType<typeof reportHfItem>> {
    for (let t = 0; t < 4; t++) {
      try {
        const r = this.s.net(() => reportHfItem(this.s.ctx, this.next.run.id, it.id, body));
        this.status = r.run.status;
        this.capLeft = r.run.capLeft;
        return r;
      } catch (e) {
        if (!(e instanceof Net)) throw e;
        yield;
      }
    }
    throw new Net('ויתרנו');
  }
  private *find(it: Next['items'][number], since: string): Generator<void, string | null> {
    for (const j of this.s.hf.list(since).filter((x) => x.prompt === it.prompt && x.job === it.job)) {
      try {
        yield* this.post(it, { status: 'submitted', providerJobId: j.id, credits: j.price });
        return j.id;
      } catch (e) {
        if (!(e instanceof GateError)) throw e;
        if (e.data?.code === 'job_conflict') return String(e.data.providerJobId);
      }
    }
    return null;
  }
  private *flow(it: Next['items'][number]): Generator<void, void> {
    let id = it.providerJobId;
    if (!id && it.status === 'unknown') id = yield* this.find(it, it.since);
    if (!id) {
      yield;
      if (this.status !== 'running') return;
      const price = this.s.hf.cost();
      if (this.intent) {
        try {
          yield* this.post(it, { status: 'unknown', intent: true, credits: price, claim: this.next.run.requeued });
        } catch (e) {
          if (!(e instanceof GateError)) throw e;
          if (['cap', 'job'].includes(String(e.data?.code))) yield* this.post(it, { status: 'failed', error: 'לא נכנס בתקציב' });
          return;
        }
        const ok = this.s.ctx.clock.t;
        yield;
        // אישור ישן לא תקף: אחרי שתיקה ארוכה מישהו אחר כבר אולי לקח את ההרצה
        if (this.s.ctx.clock.t - ok > 60_000) return;
      } else {
        const max = this.next.run.maxJobCredits;
        if ((max !== null && price > max) || (this.capLeft !== null && price > this.capLeft - this.inflight)) {
          yield* this.post(it, { status: 'failed', error: 'לא נכנס בתקציב' });
          return;
        }
      }
      this.inflight += price;
      const since = new Date(this.s.ctx.clock.t).toISOString();
      const made = this.s.hf.create(it, price);
      yield; // קריסה אפשרית בין היצירה לדיווח
      if (this.s.rnd() < 0.12) {
        // התשובה של ה-CLI הגיעה בלי מזהה: מדווחים ומחפשים
        yield* this.post(it, { status: 'unknown' });
        id = yield* this.find(it, since);
        if (!id) return;
      } else {
        try {
          yield* this.post(it, { status: 'submitted', providerJobId: made, credits: price });
          id = made;
        } catch (e) {
          if (!(e instanceof GateError)) throw e;
          return;
        }
      }
      this.inflight -= price;
    }
    let state = 'running';
    for (let t = 0; t < 12 && state === 'running'; t++) {
      yield;
      state = this.s.hf.poll(id);
    }
    if (state === 'running') return; // נגמר הזמן: נשאר "נשלח"
    if (state === 'failed') {
      yield* this.post(it, { status: 'failed', error: 'generation failed' });
      return;
    }
    let media: string | null = null;
    for (let t = 0; t < 3 && !media; t++) {
      try {
        const key = id;
        media = this.s.net(() => upload(this.s.ctx, this.s.pid, it, key)).id;
      } catch (e) {
        if (!(e instanceof Net)) throw e;
        yield;
      }
    }
    if (media) yield* this.post(it, { status: 'done', mediaId: media });
  }
  /** צעד אחד; false = סיים */
  step(): boolean {
    if (this.flows.length) {
      const k = Math.floor(this.s.rnd() * Math.min(3, this.flows.length));
      try {
        if (this.flows[k].next().done) this.flows.splice(k, 1);
      } catch (e) {
        if (!(e instanceof Net)) throw e;
        this.flows.splice(k, 1);
      }
      if (this.s.rnd() < 0.5) {
        try {
          const r = this.s.net(() => hf.reportHfRun(this.s.ctx, this.next.run.id, { claim: this.next.run.requeued }));
          this.status = r.status;
          this.capLeft = r.capLeft;
        } catch (e) {
          if (!(e instanceof Net)) throw e;
        }
      }
      return true;
    }
    for (let t = 0; t < 3; t++) {
      try {
        this.s.net(() => hf.reportHfRun(this.s.ctx, this.next.run.id, { status: 'done', error: '' }));
        return false;
      } catch (e) {
        if (!(e instanceof Net)) throw e;
      }
    }
    return false;
  }
}

class Sim {
  hf: FakeHiggsfield;
  workers: FakeWorker[] = [];
  lossy = true;
  constructor(public ctx: T, public pid: string, public rnd: () => number, o: { failRate: number; price: () => number }) {
    this.hf = new FakeHiggsfield(ctx, rnd, o);
  }
  /** בקשה שאבדה בדרך, או תשובה שאבדה אחרי שהשרת כבר ביצע */
  net<R>(fn: () => R): R {
    const x = this.lossy ? this.rnd() : 1;
    if (x < 0.07) throw new Net('הבקשה אבדה');
    const out = fn();
    if (x < 0.14) throw new Net('התשובה אבדה');
    return out;
  }
  live() {
    const out = new Map<string, number>();
    for (const j of this.hf.jobs) if (j.state !== 'failed') out.set(j.shotId, (out.get(j.shotId) ?? 0) + 1);
    return out;
  }
}

async function simulate(seed: number, o: { intent: boolean; capShots: number; manual: boolean; twoWorkers: boolean; failRate: number; priceDrift: boolean }) {
  const ctx = makeCtx();
  const { pid, shots } = await ready(ctx);
  const rnd = mulberry(seed);
  const cap = o.capShots * 2;
  const ap = autopilot(ctx, pid, { capCredits: cap, maxJobCredits: 5 });
  const sim = new Sim(ctx, pid, rnd, { failRate: o.failRate, price: () => (o.priceDrift && rnd() < 0.25 ? 2 + Math.ceil(rnd() * 4) : 2) });
  const log: string[] = [];
  let spentManually = false;
  const pending = () => prod.externalRequests(ctx, pid).images.map((i) => i!.shotId);
  const ask = (c: Ctx, by: string) => {
    const ids = pending();
    if (!ids.length) return;
    const x = rnd();
    try {
      if (x < 0.4) hf.requestHfRun(c, pid, 'images', 'all');
      else if (x < 0.6) hf.requestHfRun(c, pid, 'images', 'pilot');
      else hf.requestHfRun(c, pid, 'images', 'all', { shotIds: ids.filter(() => rnd() < 0.5) });
      log.push(`${by}:request`);
      if (by === 'owner') spentManually = true;
    } catch (e) {
      if (!(e instanceof GateError)) throw e;
    }
  };
  const check = (where: string) => {
    for (const [shot, n] of sim.live()) if (n > 1) throw new Error(`זרע ${seed}: שוט ${shot} נוצר ${n} פעמים (${where}) · ${log.slice(-25).join(' ')}`);
    const spent = spentCredits(ctx, { projectId: pid });
    const charged = sim.hf.charged();
    if (spent + 0.001 < charged) throw new Error(`זרע ${seed}: היומן סופר ${spent} ובפועל יצאו ${charged} (${where}) · ${log.slice(-25).join(' ')}`);
    if (!spentManually && charged > cap + 0.001) throw new Error(`זרע ${seed}: יצאו ${charged} מעל התקרה ${cap} (${where}) · ${log.slice(-25).join(' ')}`);
  };
  const claim = () => {
    try {
      const next = sim.net(() => hf.nextHfRun(ctx, 'pc'));
      if (next) {
        sim.workers.push(new FakeWorker(sim, next, o.intent));
        log.push(`claim(${next.items.map((i) => i.status[0]).join('')})`);
      }
    } catch (e) {
      if (!(e instanceof Net)) throw e;
      log.push('claim-lost');
    }
  };
  const stepWorker = () => {
    const w = sim.workers[Math.floor(rnd() * sim.workers.length)];
    if (w && !w.step()) sim.workers.splice(sim.workers.indexOf(w), 1);
  };
  for (let i = 0; i < 260; i++) {
    const x = rnd();
    if (x < 0.56) {
      if (!sim.workers.length || (o.twoWorkers && sim.workers.length < 2 && rnd() < 0.2)) claim();
      else stepWorker();
    } else if (x < 0.61 && sim.workers.length) {
      sim.workers.splice(Math.floor(rnd() * sim.workers.length), 1);
      log.push('crash');
    } else if (x < 0.74) ctx.advance(5 + rnd() * 200);
    else if (x < 0.78) {
      // שתיקה ארוכה: בלי כוונה-לפני-יצירה העובד היחיד מת עם התהליך; עם כוונה הוא יכול לחזור
      if (!o.twoWorkers) sim.workers.length = 0;
      ctx.advance(11 * 60);
      log.push('silence');
    } else if (x < 0.86) {
      hf.requeueStuckHfRuns(ctx);
    } else if (x < 0.94) ask(ap.auto, 'auto');
    else if (x < 0.955) {
      const run = hf.lastHfRun(ctx, pid, 'images');
      if (run) hf.cancelHfRun(ctx, run.id);
      log.push('cancel');
    } else if (x < 0.965) {
      ctx.db.prepare("UPDATE hf_runs SET status = 'cancelled' WHERE project_id = ? AND status IN ('queued','running')").run(pid);
      log.push('sql-cancel');
    } else if (x < 0.985) {
      ap.set(rnd() < 0.5 ? 'paused' : 'running');
      log.push('pause/resume');
    } else if (o.manual) ask(ctx, 'owner');
    check(`צעד ${i}`);
  }
  // סוף רגוע: רשת תקינה, עובד אחד — הכל חייב להיסגר, בלי כפילות ובלי תקציב שנעלם
  sim.lossy = false;
  sim.workers.length = 0;
  ap.set('running');
  if (!o.manual) ctx.db.prepare('UPDATE autopilot_runs SET policy = ? WHERE id = ?').run(JSON.stringify({ route: 'credits', capCredits: 10_000, maxJobCredits: 100 }), ap.id);
  spentManually = true;
  for (let i = 0; i < 600; i++) {
    ctx.advance(30);
    hf.requeueStuckHfRuns(ctx);
    if (!sim.workers.length) claim();
    stepWorker();
    if (!sim.workers.length && pending().length && !ctx.db.prepare("SELECT 1 FROM hf_runs WHERE status IN ('queued','running')").get()) {
      try {
        hf.requestHfRun(o.manual ? ctx : ap.auto, pid, 'images', 'all');
      } catch (e) {
        if (!(e instanceof GateError)) throw e;
      }
    }
    check(`סיום ${i}`);
    if (!pending().length && !ctx.db.prepare("SELECT 1 FROM hf_runs WHERE status IN ('queued','running')").get() && !sim.workers.length) break;
  }
  return { ctx, pid, shots, sim };
}

describe('סימולציה: שום רצף לא יוצר שוט פעמיים ולא עובר את התקרה', () => {
  const finish = (r: Awaited<ReturnType<typeof simulate>>, seed: number) => {
    const frames = listMedia(r.ctx.db, r.pid, 'frame');
    expect(new Set(frames.map((m) => m.shotId)).size, `זרע ${seed}: חסרות תמונות`).toBe(r.shots.length);
    expect([...unresolvedItems(r.ctx, r.pid, 'frame').values()].flat(), `זרע ${seed}: פריטים פתוחים`).toEqual([]);
    expect(spentCredits(r.ctx, { projectId: r.pid }), `זרע ${seed}: היומן מול החיוב בפועל`).toBe(r.sim.hf.charged());
  };

  it('עובד לפי החוזה הבסיסי (מדווח מזהה, מחפש לפני יצירה חוזרת)', async () => {
    for (let seed = 1; seed <= 40; seed++) finish(await simulate(seed, { intent: false, capShots: 3 + (seed % 4), manual: false, twoWorkers: false, failRate: 0.15, priceDrift: false }), seed);
  }, 120_000);

  it('עם לחיצות ידניות של אוהד באמצע', async () => {
    for (let seed = 101; seed <= 125; seed++) finish(await simulate(seed, { intent: false, capShots: 4, manual: true, twoWorkers: false, failRate: 0.1, priceDrift: false }), seed);
  }, 120_000);

  it('עם אישור לפני יצירה: שני עובדים, עובד שנתקע וחוזר, ומחיר שמשתנה אצל הספק', async () => {
    for (let seed = 201; seed <= 240; seed++) finish(await simulate(seed, { intent: true, capShots: 3 + (seed % 5), manual: false, twoWorkers: true, failRate: 0.15, priceDrift: true }), seed);
  }, 120_000);
});

describe('HTTP', () => {
  it('next עם שם ויתרה, דיווח על פריט, מצב ההרצה, ביטול, ושגיאה עם קוד', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    const app = await buildApp(ctx);
    const ap = autopilot(ctx, pid);
    const r = hf.requestHfRun(ap.auto, pid, 'images', 'all');
    expect((await app.inject({ url: '/api/hf/next' })).statusCode).toBe(204);
    expect(workerBeats(ctx).find((b) => b.name === 'hf')).toMatchObject({ online: true, info: 'old-worker' });
    const next = (await app.inject({ url: '/api/hf/next?worker=pc1&balance=4321.5' })).json();
    expect(next.run).toMatchObject({ id: r.id, capLeft: 150, maxJobCredits: 100, balanceFloor: 1000, requeued: 0 });
    expect(workerBeats(ctx).find((b) => b.name === 'hf')!.info).toBe('balance:4321.5');
    const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload });
    const it0 = await post(`/api/hf/runs/${r.id}/items/${next.items[0].id}`, { status: 'submitted', providerJobId: 'X1' });
    expect(it0.json()).toMatchObject({ item: { status: 'submitted', providerJobId: 'X1' }, run: { status: 'running', capLeft: 148 } });
    const taken = await post(`/api/hf/runs/${r.id}/items/${next.items[1].id}`, { status: 'submitted', providerJobId: 'X1' });
    expect([taken.statusCode, taken.json().code]).toEqual([409, 'job_taken']);
    // היתרה נשמרת גם בדיווח בלי יתרה
    ctx.advance(60);
    expect((await post(`/api/hf/runs/${r.id}`, {})).json()).toMatchObject({ status: 'running', capLeft: 148 });
    expect(workerBeats(ctx).find((b) => b.name === 'hf')!.info).toBe('balance:4321.5');
    const got = (await app.inject({ url: `/api/hf/runs/${r.id}` })).json();
    expect(got.items).toHaveLength(shots.length);
    expect(got.run.beatAt).toBe(ctx.now().toISOString());
    expect((await post(`/api/hf/runs/${r.id}/cancel`, {})).json()).toMatchObject({ status: 'cancelled' });
    expect((await post(`/api/hf/runs/${r.id}`, {})).json()).toMatchObject({ status: 'cancelled', capLeft: 0 });
    expect((await app.inject({ url: '/api/hf/runs/nope' })).statusCode).toBe(404);
    // בקשת הרצה של אוהד דרך ה-HTTP לא יכולה להתחזות לטייס
    const manual = (await post(`/api/projects/${pid}/production/images/hf-run`, { scope: 'pilot', by: 'טייס אוטומטי', autopilotRun: ap.id })).json();
    expect(manual).toMatchObject({ requestedBy: 'אוהד', autopilotRun: null });
  });
});

describe('שוטי פנים בקרדיטים כשההפקה על אנלימיטד', () => {
  it('הרצת פנים שעברה את השער מקבלת יתרה מהעובד (capLeft) גם כשהמסלול אנלימיטד', async () => {
    const ctx = makeCtx();
    const { pid } = await readyToAnimate(ctx, (n) => (n === 1 ? { character: 'a young woman' } : {}));
    const ap = autopilot(ctx, pid, { route: 'unlimited', capCredits: 1000 });
    const r = hf.requestHfRun(ap.auto, pid, 'animation', 'all', { group: 'faces', faceResolution: '1080p', custom: true });
    expect(r.total).toBe(1);
    const next = hf.nextHfRun(ctx, 'pc')!;
    expect(next.items).toHaveLength(1);
    expect(next.run.capLeft).toBeGreaterThan(0);
  });
});

describe('תקרה לכל משפחת מודלים בפרויקט', () => {
  it('Seedance 500, Kling 200, תמונות 150: חריגה = קוד family עם המשפחה, העלות, מה שיצא והתקרה; שוויון מותר; הבעלים מעלה תקרה', async () => {
    const ctx = makeCtx();
    const { pid } = await ready(ctx);
    const ap = autopilot(ctx, pid, { capCredits: 10000 });
    const go = (items: Array<{ est: number; model?: string; kind?: 'frame' | 'clip' }>) => guardSpend(ap.auto, pid, { items, what: 'הנפשה' });
    expect(gate(() => go(Array(9).fill({ est: 60, model: 'Seedance 2.0' })))).toMatchObject({
      code: 'family',
      family: 'seedance',
      est: 540,
      spent: 0,
      cap: 500,
    });
    expect(() => go(Array(5).fill({ est: 100, model: 'Seedance 2.0' }))).not.toThrow();
    expect(gate(() => go([{ est: 70, model: 'Kling 3.0' }, { est: 70, model: 'kling3_0' }, { est: 60.5, model: 'Kling 3.0' }]))).toMatchObject({ code: 'family', family: 'kling', est: 200.5, cap: 200 });
    expect(gate(() => go([{ est: 80, kind: 'frame' }, { est: 71, model: 'Nano Banana Pro' }]))).toMatchObject({ code: 'family', family: 'image', est: 151, cap: 150 });
    // משפחה בלי תקרה (מודל אחר) — רק התקרה הכוללת
    expect(() => go(Array(9).fill({ est: 100, model: 'Veo 3.1' }))).not.toThrow();
    // הבעלים העלה את התקרה של Seedance
    ctx.db.prepare('UPDATE autopilot_runs SET policy = ? WHERE id = ?').run(JSON.stringify({ route: 'credits', capCredits: 10000, modelCaps: { seedance: 900 } }), ap.id);
    expect(() => go(Array(9).fill({ est: 100, model: 'Seedance 2.0' }))).not.toThrow();
    expect(gate(() => go([{ est: 80, kind: 'frame' }, { est: 71, kind: 'frame' }])).family).toBe('image');
  });

  it('מה שכבר שמור על אותה משפחה נספר: הרצת תמונות שמורה ואז עוד תמונות מעבר לתקרה', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    const ap = autopilot(ctx, pid, { capCredits: 10000 });
    hf.requestHfRun(ap.auto, pid, 'images', 'all');
    const reserved = spentByFamily(ctx, pid);
    expect(reserved.image).toBe(shots.length * 2);
    expect(reserved.kling + reserved.seedance).toBe(0);
    const over = 150 - shots.length * 2 + 1;
    const half = Math.floor(over / 2);
    expect(gate(() => guardSpend(ap.auto, pid, { items: [{ est: half, kind: 'frame' }, { est: over - half, kind: 'frame' }], what: 'תמונות' }))).toMatchObject({ code: 'family', family: 'image', est: over, spent: shots.length * 2, cap: 150 });
    // Kling לא מושפע מהתמונות
    expect(() => guardSpend(ap.auto, pid, { items: [{ est: 100, model: 'Kling 3.0' }, { est: 100, model: 'Kling 3.0' }], what: 'הנפשה' })).not.toThrow();
  });

  it('שיוך שורה למשפחה: מודל הפריט קודם; בלי מודל — פריים = תמונות, קליפ לפי מודלי ההרצה רק כשכולם מאותה משפחה', () => {
    const row = (p: Partial<Parameters<typeof rowFamily>[0]>) => rowFamily({ kind: 'clip', model: null, run_model: null, run_face_model: null, run_other_model: null, ...p } as never);
    expect(row({ model: 'Seedance 2.0', run_model: 'Kling 3.0' })).toBe('seedance');
    expect(row({ kind: 'frame' })).toBe('image');
    expect(row({ run_model: 'Kling 3.0', run_face_model: 'kling3_0' })).toBe('kling');
    expect(row({ run_model: 'Kling 3.0', run_face_model: 'Seedance 2.0' })).toBe('other');
    expect(row({})).toBe('other');
  });

  it('קליפ ישן בלי מודל בהרצה "לפי השוט" נספר גם בתקרת Seedance וגם בתקרת Kling, ונחסם בתקרת Seedance', async () => {
    const fams = (p: Partial<Parameters<typeof rowFamilies>[0]>) => rowFamilies({ kind: 'clip', model: null, run_model: null, run_face_model: null, run_other_model: null, ...p } as never);
    expect(fams({})).toEqual(['seedance', 'kling']);
    expect(fams({ run_model: 'Kling 3.0' })).toEqual(['kling']);
    expect(fams({ model: 'Veo 3.1' })).toEqual(['other']);
    expect(fams({ kind: 'frame' })).toEqual(['image']);
    const ctx = makeCtx();
    const { pid } = await readyToAnimate(ctx);
    const ap = autopilot(ctx, pid, { capCredits: 10000 });
    hf.requestHfRun(ap.auto, pid, 'animation', 'all');
    // כמו שורה מלפני v31: בלי מודל, וההרצה לא קבעה מודל מפורש
    ctx.db.prepare("UPDATE hf_run_items SET model = NULL WHERE kind = 'clip'").run();
    const fam = spentByFamily(ctx, pid);
    expect(fam.seedance).toBeGreaterThan(0);
    expect(fam.seedance).toBe(fam.kling);
    expect(fam.other).toBe(0);
    // 480 קרדיטים חדשים על Seedance: בלי הספירה של השורות הישנות זה היה עובר (480 < 500)
    expect(gate(() => guardSpend(ap.auto, pid, { items: Array(8).fill({ est: 60, model: 'Seedance 2.0' }), what: 'הנפשה' }))).toMatchObject({ code: 'family', family: 'seedance', spent: fam.seedance });
  });

  it('העובד מקבל capLeft שמוגבל גם בתקרה של המשפחה שמחכה בהרצה (Kling 200), לא רק בתקרה הכוללת', async () => {
    const ctx = makeCtx();
    const { pid } = await readyToAnimate(ctx);
    const ap = autopilot(ctx, pid, { capCredits: 5000 });
    hf.requestHfRun(ap.auto, pid, 'animation', 'all');
    const next = hf.nextHfRun(ctx, 'pc')!;
    const fam = spentByFamily(ctx, pid);
    const thisRun = sum(next.items.map((i) => i.credits ?? 0));
    expect(next.run.capLeft).toBe(Math.round((200 - (fam.kling - thisRun)) * 100) / 100);
    expect(next.run.capLeft).toBeLessThanOrEqual(200);
  });
});

function sum(xs: number[]) {
  return xs.reduce((a, b) => a + b, 0);
}
