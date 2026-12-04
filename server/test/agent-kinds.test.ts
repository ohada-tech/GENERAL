import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { AUTOPILOT_ACTOR, autoCtx, GateError } from '../src/context.js';
import { currentStoryboard, listScripts, listShots } from '../src/db/repo.js';
import { drain } from '../src/jobs/worker.js';
import { parseAgentResult } from '../src/services/agent-prompts.js';
import * as agent from '../src/services/agent-tasks.js';
import { createRule } from '../src/services/dna.js';
import { latestQuality, saveQualityReport } from '../src/services/quality.js';
import { workerBeats } from '../src/services/worker-beats.js';
import * as cmd from '../src/workflow/commands.js';
import * as prod from '../src/workflow/production.js';
import { makeCtx, projectWithBrief, sampleMedia } from './helpers.js';

type T = ReturnType<typeof makeCtx>;
const png = () => sampleMedia().png;

async function ready(ctx: T) {
  const p = projectWithBrief(ctx);
  cmd.updateProject(ctx, p.id, { settings: { generator: 'higgsfield', hfRoute: 'unlimited', imageModel: 'nano-banana-pro' } as never });
  cmd.completeBrief(ctx, p.id);
  await drain(ctx);
  const v = listScripts(ctx.db, p.id)[0];
  cmd.approveScriptInternal(ctx, v.id);
  cmd.recordClientApproval(ctx, v.id, { approvedBy: 'לקוח' });
  await drain(ctx);
  const sb = currentStoryboard(ctx.db, p.id)!;
  for (const s of listShots(ctx.db, sb.id))
    cmd.updateShot(ctx, s.id, { character: '', imagePrompt: `Product hero number ${s.number} on a table`, animationPrompt: `slow push in ${s.number}`, action: 'product', shotType: 'wide', durationSec: 4 });
  for (const s of listShots(ctx.db, sb.id)) cmd.setShotApproval(ctx, s.id, 'approved');
  cmd.approveStoryboard(ctx, p.id);
  return { pid: p.id, shots: listShots(ctx.db, currentStoryboard(ctx.db, p.id)!.id) };
}

const frame = (ctx: T, pid: string, shotId: string, source = 'higgsfield-unlimited') =>
  prod.addExternalMedia(ctx, pid, { kind: 'frame', shotId, data: png(), mime: 'image/png', filename: 'f.png', source });
const finalMedia = (ctx: T, pid: string) => prod.addExternalMedia(ctx, pid, { kind: 'final', data: png(), mime: 'video/mp4', filename: 'final.mp4', source: 'edit-engine' });

let seq = 0;
function autopilot(ctx: T, pid: string, status = 'running') {
  const id = `ap-${++seq}`;
  const at = ctx.now().toISOString();
  ctx.db
    .prepare("INSERT INTO autopilot_runs (id, project_id, status, step, policy, started_at, updated_at) VALUES (?, ?, ?, 'images', ?, ?, ?)")
    .run(id, pid, status, JSON.stringify({ route: 'unlimited', capCredits: 0 }), at, at);
  return { id, auto: autoCtx(ctx, id), set: (s: string) => ctx.db.prepare('UPDATE autopilot_runs SET status = ? WHERE id = ?').run(s, id) };
}

function gate(fn: () => unknown) {
  try {
    fn();
  } catch (e) {
    if (e instanceof GateError) return { status: e.statusCode, message: e.message };
    throw e;
  }
  throw new Error('הפעולה הצליחה, ציפינו לשגיאה');
}
const progress = (ctx: T, pid: string) =>
  ctx.db.prepare("SELECT actor, message FROM events WHERE project_id = ? AND type = 'project.progress' ORDER BY rowid").all(pid) as Array<{ actor: string; message: string }>;
const line = (o: unknown) => `RESULT_JSON: ${JSON.stringify(o)}`;

describe('RESULT_JSON', () => {
  it('שורה אחת, בלוק מגודר, האחרונה קובעת, פגום = מתועד ולא נקרא, והטקסט לאוהד בלי השורות', () => {
    expect(parseAgentResult('נוצרו 2 תמונות\nRESULT_JSON: {"produced":[{"shotId":"a"}],"notes":"x } y"}')).toEqual({ text: 'נוצרו 2 תמונות', data: { produced: [{ shotId: 'a' }], notes: 'x } y' }, error: '' });
    expect(parseAgentResult('סיכום\nRESULT_JSON:\n```json\n{"passed":true}\n```\n')).toMatchObject({ text: 'סיכום', data: { passed: true } });
    expect(parseAgentResult('סיכום\n```json\nRESULT_JSON: {"passed":false}\n```')).toMatchObject({ text: 'סיכום', data: { passed: false } });
    expect(parseAgentResult('דוגמה: RESULT_JSON: {"expected":1}\nבסוף\nRESULT_JSON: {"expected":7}')).toMatchObject({ text: 'דוגמה: \nבסוף', data: { expected: 7 } });
    const bad = parseAgentResult('סיימתי\nRESULT_JSON: {"produced": [1, 2');
    expect(bad).toMatchObject({ text: 'סיימתי', data: null });
    expect(bad.error).toContain('RESULT_JSON');
    expect(parseAgentResult('RESULT_JSON: [1,2]')).toMatchObject({ data: null, error: expect.stringContaining('RESULT_JSON') });
    expect(parseAgentResult('RESULT_JSON:\n```\n[1,2]\n```')).toMatchObject({ data: null, error: expect.stringContaining('לא אובייקט') });
    expect(parseAgentResult('רק טקסט')).toEqual({ text: 'רק טקסט', data: null, error: '' });
  });
});

describe('סוגי משימות', () => {
  it('השלב נגזר מהסוג, מי ביקש נשמר, והקלט נשמר בלי שדות פנימיים', async () => {
    const ctx = makeCtx();
    const { pid } = await ready(ctx);
    const run = autopilot(ctx, pid);
    const look = agent.requestAgentTask(run.auto, pid, { kind: 'look', stage: 'images' });
    expect(look).toMatchObject({ kind: 'look', stage: 'look', requestedBy: AUTOPILOT_ACTOR, autopilotRun: run.id, outcome: 'active', produced: null, expected: null });
    const fl = agent.requestAgentTask(ctx, pid, { kind: 'flight', input: { a: 1, _targets: ['x'] } });
    expect(fl).toMatchObject({ stage: 'flight', requestedBy: 'אוהד', autopilotRun: null, input: { a: 1 } });
    expect(agent.requestAgentTask(ctx, pid, { kind: 'qa', stage: 'animation', by: 'בודק' })).toMatchObject({ stage: 'animation', requestedBy: 'בודק' });
    expect(progress(ctx, pid).some((e) => e.actor === AUTOPILOT_ACTOR && e.message.includes('דמויות ולוק'))).toBe(true);
    expect(gate(() => agent.requestAgentTask(ctx, pid, { kind: 'dance' }))).toMatchObject({ status: 400 });
  });

  it('בדיקה סופית ותיקון עריכה דורשים סרטון סופי של הפרויקט; מושן דורש שוטי מושן; לוק דורש סטורי בורד', async () => {
    const ctx = makeCtx();
    const { pid } = await ready(ctx);
    expect(gate(() => agent.requestAgentTask(ctx, pid, { kind: 'final_qa', input: { round: 1 } }))).toMatchObject({ status: 400 });
    const m = frame(ctx, pid, listShots(ctx.db, currentStoryboard(ctx.db, pid)!.id)[0].id);
    expect(gate(() => agent.requestAgentTask(ctx, pid, { kind: 'final_qa', input: { mediaId: m.id } }))).toMatchObject({ status: 400 });
    const f = finalMedia(ctx, pid);
    expect(agent.requestAgentTask(ctx, pid, { kind: 'final_qa', input: { mediaId: f.id, round: 2 } })).toMatchObject({ stage: 'editing', title: expect.stringContaining('סבב 2') });
    expect(gate(() => agent.requestAgentTask(ctx, pid, { kind: 'edit_fix', input: { mediaId: f.id, issues: [] } }))).toMatchObject({ status: 400 });
    expect(gate(() => agent.requestAgentTask(ctx, pid, { kind: 'motion' }))).toMatchObject({ status: 409 });
    const other = projectWithBrief(ctx);
    expect(gate(() => agent.requestAgentTask(ctx, other.id, { kind: 'look' }))).toMatchObject({ status: 409 });
  });

  it('מושן: רק שוטי מושן נכנסים, והשרת סופר קליפים שעלו', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    cmd.reopenStoryboard(ctx, pid);
    cmd.updateShot(ctx, shots[0].id, { animationModel: 'מושן גרפיק בקוד', animationPrompt: 'Animated counter of bookings, RTL' });
    for (const s of shots) cmd.setShotApproval(ctx, s.id, 'approved');
    cmd.approveStoryboard(ctx, pid);
    const motion = prod.externalRequests(ctx, pid).motion.map((s) => s.shotId);
    expect(motion).toEqual([shots[0].id]);
    const t = agent.requestAgentTask(ctx, pid, { kind: 'motion', shotIds: [shots[0].id, shots[1].id] });
    expect(t).toMatchObject({ stage: 'motion', expected: 1, produced: 0 });
    const next = agent.nextTask(ctx, 'pc')!;
    expect(next.prompt).toContain(`id ${shots[0].id}`);
    expect(next.prompt).not.toContain(`id ${shots[1].id}`);
    expect(next.prompt).toContain('source=code-motion');
    ctx.advance(5);
    prod.addExternalMedia(ctx, pid, { kind: 'clip', shotId: shots[0].id, data: png(), mime: 'video/mp4', filename: 'm.mp4', source: 'code-motion' });
    const done = agent.reportTask(ctx, t.id, { status: 'done', result: `נבנה\n${line({ shots: [{ shotId: shots[0].id, ok: true }] })}`, worker: 'pc' });
    expect(done).toMatchObject({ produced: 1, expected: 1, outcome: 'done' });
  });
});

describe('"הסתיים" הוא לא "נוצר"', () => {
  it('אנלימיטד שהסתיים בלי אף תוצר הוא חלקי; Claude לא יכול להעלות את המספר, רק להוריד', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    const t = agent.requestAgentTask(ctx, pid, { kind: 'hf_unlimited', stage: 'images', scope: 'all' });
    expect(t.expected).toBe(shots.length);
    agent.nextTask(ctx, 'pc');
    // 0 מתוך n, ו-Claude אומר שהכל נוצר
    const claimed = line({ produced: shots.map((s) => ({ shotId: s.id })), expected: shots.length, blockedBy: [] });
    const r = agent.reportTask(ctx, t.id, { status: 'done', result: `נוצרו כל התמונות\n${claimed}`, worker: 'pc' });
    expect(r).toMatchObject({ status: 'done', outcome: 'partial', produced: 0, expected: shots.length, result: 'נוצרו כל התמונות' });
    expect(progress(ctx, pid).at(-1)!.message).toContain(`(0 מתוך ${shots.length})`);

    // שני תוצרים שעלו מאז ההתחלה, Claude מדווח על אחד — נספר אחד. העלאה ידנית של אוהד לא נספרת
    const t2 = agent.requestAgentTask(ctx, pid, { kind: 'hf_unlimited', stage: 'images', shotIds: [shots[0].id, shots[1].id] });
    agent.nextTask(ctx, 'pc');
    ctx.advance(10);
    frame(ctx, pid, shots[0].id);
    frame(ctx, pid, shots[1].id, 'manual');
    const r2 = agent.reportTask(ctx, t2.id, { status: 'done', result: line({ produced: [{ shotId: shots[0].id }] }), worker: 'pc' });
    expect(r2).toMatchObject({ produced: 1, expected: 2, outcome: 'partial' });
    const r3 = agent.getTask(ctx, t.id);
    expect(r3.produced).toBe(0);
  });

  it('נחסם: Upgrade Required → blocked עם הקוד; קוד לא מוכר → other; כישלון בלי דוח → failed', async () => {
    const ctx = makeCtx();
    const { pid } = await ready(ctx);
    const t = agent.requestAgentTask(ctx, pid, { kind: 'hf_unlimited', stage: 'images', scope: 'pilot' });
    agent.nextTask(ctx, 'pc');
    const r = agent.reportTask(ctx, t.id, { status: 'done', result: `לא נוצר\n${line({ produced: [], blockedBy: [{ code: 'upgrade_required', detail: 'Upgrade Required' }, { code: 'weird', detail: 'x' }] })}` });
    expect(r.outcome).toBe('blocked');
    expect(r.blockedBy).toEqual([
      { code: 'upgrade_required', detail: 'Upgrade Required' },
      { code: 'other', detail: 'x' },
    ]);
    const q = agent.requestAgentTask(ctx, pid, { kind: 'qa', stage: 'images' });
    agent.nextTask(ctx, 'pc');
    expect(agent.reportTask(ctx, q.id, { status: 'failed', result: 'Claude Code נעצר (1)' }).outcome).toBe('failed');
  });

  it('בדיקת מוכנות: בדיקה שנכשלה הופכת לחסימה גם כש-Claude לא רשם אותה; בלי דוח = נכשל', async () => {
    const ctx = makeCtx();
    const { pid } = await ready(ctx);
    const t = agent.requestAgentTask(ctx, pid, { kind: 'flight' });
    agent.nextTask(ctx, 'pc');
    const checks = [
      { id: 'chrome', ok: true, detail: '3 טאבים' },
      { id: 'unlimited', ok: false, detail: 'הכפתור מציג 2 קרדיטים' },
      { id: 'elevenlabs', ok: false, detail: 'לא נבדק' },
    ];
    const r = agent.reportTask(ctx, t.id, { status: 'done', result: `לא מוכן\n${line({ checks })}` });
    expect(r).toMatchObject({ outcome: 'blocked', blockedBy: [{ code: 'no_unlimited', detail: expect.stringContaining('קרדיטים') }] });
    const t2 = agent.requestAgentTask(ctx, pid, { kind: 'flight' });
    agent.nextTask(ctx, 'pc');
    expect(agent.reportTask(ctx, t2.id, { status: 'done', result: 'הכל בסדר' }).outcome).toBe('failed');
  });

  it('בדיקת איכות: נספרים רק הטייקים שקיבלו ציון מאז שהמשימה התחילה', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    const media = shots.map((s) => frame(ctx, pid, s.id));
    prod.setMediaQa(ctx, media[0].id, { verdict: 'pass', note: 'ישן' });
    ctx.advance(5);
    const t = agent.requestAgentTask(ctx, pid, { kind: 'qa', stage: 'images' });
    expect(t.expected).toBe(shots.length);
    agent.nextTask(ctx, 'pc');
    ctx.advance(5);
    prod.setMediaQa(ctx, media[1].id, { verdict: 'fail', note: 'יד' });
    const r = agent.reportTask(ctx, t.id, { status: 'done', result: line({ passed: 3, failed: 1 }) });
    expect(r).toMatchObject({ produced: 1, expected: shots.length, outcome: shots.length > 1 ? 'partial' : 'done' });
  });
});

describe('הבדיקה הסופית נשמרת כדוח של הסרטון', () => {
  async function finalTask(ctx: T) {
    const { pid, shots } = await ready(ctx);
    const f = finalMedia(ctx, pid);
    const t = agent.requestAgentTask(ctx, pid, { kind: 'final_qa', input: { mediaId: f.id, round: 3 } });
    agent.nextTask(ctx, 'pc');
    return { pid, shots, f, t };
  }

  it('עבר: נשמר עם הסבב, הממצאים (כולל level) והשוט לפי מספר; סיום כפול לא שומר פעמיים', async () => {
    const ctx = makeCtx();
    const { pid, shots, f, t } = await finalTask(ctx);
    const res = { passed: true, score: 91, summary: 'נקי', rulesChecked: [], issues: [{ shotNumber: shots[0].number, atSec: 1.5, severity: 'warn', level: 'edit', issue: 'קאט מוקדם', fix: 'להזיז 2 פריימים' }] };
    const body = { status: 'done', result: `עבר\n${line(res)}`, worker: 'pc' };
    expect(agent.reportTask(ctx, t.id, body).outcome).toBe('done');
    agent.reportTask(ctx, t.id, body);
    const q = latestQuality(ctx, pid, 'final', f.id)!;
    expect(q).toMatchObject({ verdict: 'pass', passed: true, round: 3, score: 91 });
    expect(q.issues[0]).toMatchObject({ level: 'edit', shotId: shots[0].id, atSec: 1.5, severity: 'warn' });
    expect((ctx.db.prepare("SELECT COUNT(*) AS n FROM quality_reports WHERE subject = 'final'").get() as { n: number }).n).toBe(1);
    expect(progress(ctx, pid).filter((e) => e.message.startsWith('✓ בדיקה סופית')).length).toBe(1);
  });

  it('ממצא חוסם = לא עבר גם כש-Claude כתב passed; כלל ברזל שלא נבדק = לא ודאי; בלי דוח = אין דוח', async () => {
    const ctx = makeCtx();
    const a = await finalTask(ctx);
    agent.reportTask(ctx, a.t.id, { status: 'done', result: line({ passed: true, score: 88, issues: [{ severity: 'fail', level: 'voice', issue: 'מילה חתוכה', atSec: 9 }] }) });
    expect(latestQuality(ctx, a.pid, 'final', a.f.id)).toMatchObject({ verdict: 'fail', passed: false });

    const ctx2 = makeCtx();
    createRule(ctx2, { id: 'edit.min-two-seconds', stage: 'edit', strength: 'iron', rule: 'כל שוט לפחות 2 שניות', check: 'אורך כל שוט' });
    const b = await finalTask(ctx2);
    expect(agent.getTask(ctx2, b.t.id)).toBeTruthy();
    const prompt = (ctx2.db.prepare('SELECT prompt FROM agent_tasks WHERE id = ?').get(b.t.id) as { prompt: string }).prompt;
    expect(prompt).toContain('[edit.min-two-seconds] (IRON)');
    agent.reportTask(ctx2, b.t.id, { status: 'done', result: line({ passed: true, score: 95, rulesChecked: [], issues: [] }) });
    const q = latestQuality(ctx2, b.pid, 'final', b.f.id)!;
    expect(q).toMatchObject({ verdict: 'unsure', passed: false });
    expect(q.summary).toContain('edit.min-two-seconds');

    const ctx3 = makeCtx();
    const c = await finalTask(ctx3);
    expect(agent.reportTask(ctx3, c.t.id, { status: 'done', result: 'צפיתי, נראה טוב' }).outcome).toBe('failed');
    expect(latestQuality(ctx3, c.pid, 'final', c.f.id)).toBeNull();
  });
});

describe('חכירה, חזרה לתור וביטול', () => {
  it('20 דקות שקט ← חוזרת לתור פעם אחת עם "לא לעשות שוב"; שוב שקט ← נכשלת בהודעה ברורה; דיווח מאוחר על סיום נרשם', async () => {
    const ctx = makeCtx();
    const { pid } = await ready(ctx);
    const t = agent.requestAgentTask(ctx, pid, { kind: 'hf_unlimited', stage: 'images', scope: 'all' });
    expect(agent.nextTask(ctx, 'pc')!.prompt).not.toContain('RESTARTED');
    ctx.advance(19 * 60);
    agent.reportTask(ctx, t.id, { log: 'עובד', worker: 'pc' });
    ctx.advance(19 * 60);
    expect(agent.requeueStuckAgentTasks(ctx)).toBe(0);
    ctx.advance(2 * 60);
    expect(agent.requeueStuckAgentTasks(ctx)).toBe(1);
    expect(agent.getTask(ctx, t.id)).toMatchObject({ status: 'queued', requeued: 1 });
    const again = agent.nextTask(ctx, 'pc')!;
    expect(again.prompt.startsWith('RESTARTED TASK')).toBe(true);
    ctx.advance(21 * 60);
    expect(agent.requeueStuckAgentTasks(ctx)).toBe(1);
    const failed = agent.getTask(ctx, t.id);
    expect(failed).toMatchObject({ status: 'failed', outcome: 'failed' });
    expect(failed.result).toContain('הפסיק לדווח');
    expect(agent.requeueStuckAgentTasks(ctx)).toBe(0);
    // העובד חזר ומדווח שסיים: העובדה נרשמת
    expect(agent.reportTask(ctx, t.id, { status: 'done', result: 'נוצרו', worker: 'pc' }).status).toBe('done');
    // סיום שנשלח שוב לא משנה כלום
    const before = progress(ctx, pid).length;
    agent.reportTask(ctx, t.id, { status: 'failed', result: 'אחר', worker: 'pc' });
    expect(agent.getTask(ctx, t.id)).toMatchObject({ status: 'done', result: 'נוצרו' });
    expect(progress(ctx, pid).length).toBe(before);
  });

  it('עובד שחזר לפני שמישהו לקח את המשימה ממשיך בה; עובד אחר לא נוגע במשימה שלא שלו', async () => {
    const ctx = makeCtx();
    const { pid } = await ready(ctx);
    const t = agent.requestAgentTask(ctx, pid, { kind: 'qa', stage: 'images' });
    agent.nextTask(ctx, 'pc-a');
    ctx.advance(25 * 60);
    agent.requeueStuckAgentTasks(ctx);
    expect(agent.reportTask(ctx, t.id, { log: 'חזרתי', worker: 'pc-a' })).toMatchObject({ status: 'running' });
    expect(agent.nextTask(ctx, 'pc-b')).toBeNull();
    expect(agent.reportTask(ctx, t.id, { status: 'done', result: 'x', worker: 'pc-b' }).status).toBe('running');
    expect(agent.reportTask(ctx, t.id, { status: 'done', result: 'x', worker: 'pc-a' }).status).toBe('done');
  });

  it('בוטלה: נשארת מבוטלת, הדיווח מחזיר cancelled, והתחזוקה לא מחזירה אותה', async () => {
    const ctx = makeCtx();
    const { pid } = await ready(ctx);
    const t = agent.requestAgentTask(ctx, pid, { kind: 'qa', stage: 'images' });
    agent.nextTask(ctx, 'pc');
    agent.cancelTask(ctx, t.id);
    expect(agent.reportTask(ctx, t.id, { log: 'עוד רץ', worker: 'pc' })).toMatchObject({ status: 'cancelled', outcome: 'cancelled' });
    expect(agent.reportTask(ctx, t.id, { status: 'done', result: 'סיימתי' })).toMatchObject({ status: 'cancelled' });
    ctx.advance(60 * 60);
    expect(agent.requeueStuckAgentTasks(ctx)).toBe(0);
    expect(agent.getTask(ctx, t.id).status).toBe('cancelled');
  });

  it('פרויקט מושהה ← לא נמסר; משימה של טייס מושהה ← לא נמסרת; בדיקת מוכנות נמסרת תמיד; דופק נרשם', async () => {
    const ctx = makeCtx();
    const { pid } = await ready(ctx);
    const run = autopilot(ctx, pid);
    const t = agent.requestAgentTask(run.auto, pid, { kind: 'qa', stage: 'images' });
    run.set('paused');
    expect(agent.nextTask(ctx, 'pc')).toBeNull();
    expect(workerBeats(ctx).find((b) => b.name === 'agent')).toMatchObject({ online: true, info: 'pc' });
    run.set('waiting');
    ctx.db.prepare("UPDATE projects SET pipeline_state = 'paused' WHERE id = ?").run(pid);
    expect(agent.nextTask(ctx, 'pc')).toBeNull();
    const fl = agent.requestAgentTask(ctx, pid, { kind: 'flight' });
    expect(agent.nextTask(ctx, 'pc')!.id).toBe(fl.id);
    ctx.db.prepare("UPDATE projects SET pipeline_state = 'active' WHERE id = ?").run(pid);
    expect(agent.nextTask(ctx, 'pc')!.id).toBe(t.id);
    expect(agent.nextTask(ctx, 'pc')).toBeNull();
  });
});

describe('ההוראות', () => {
  it('DNA, החלטות, חוזה התוצאה ובדיקת "שום דבר אחר לא השתנה"; היוצר לא שופט את עצמו; תיקון מהיר נשאר בלי סקילים', async () => {
    const ctx = makeCtx();
    createRule(ctx, { id: 'image.no-generic', stage: 'image', strength: 'strong', rule: 'בלי סצנות גנריות', check: 'השוט ספציפי למוצר' });
    const { pid, shots } = await ready(ctx);
    const prompt = (id: string) => (ctx.db.prepare('SELECT prompt FROM agent_tasks WHERE id = ?').get(id) as { prompt: string }).prompt;
    const gen = prompt(agent.requestAgentTask(ctx, pid, { kind: 'hf_unlimited', stage: 'images', scope: 'all' }).id);
    expect(gen).toContain('[image.no-generic] (STRONG)');
    expect(gen).toContain('nothing else changed');
    expect(gen).toContain('do NOT write a verdict on your own takes');
    expect(gen).toContain('UNLIMITED ONLY');
    expect(gen.trim().split('\n').at(-1)).toMatch(/^RESULT_JSON: \{"produced"/);
    const qa = prompt(agent.requestAgentTask(ctx, pid, { kind: 'qa', stage: 'animation' }).id);
    expect(qa).toContain('every 1/8 second');
    expect(qa).toContain('"unsure"');
    expect(qa).toContain('"rules"');
    expect(qa).toContain('CONTINUITY');
    const fl = prompt(agent.requestAgentTask(ctx, pid, { kind: 'flight' }).id);
    expect(fl).toContain('CHANGE NOTHING');
    expect(fl).not.toContain('image.no-generic');
    const look = prompt(agent.requestAgentTask(ctx, pid, { kind: 'look' }).id);
    expect(look).toContain('second-brain');
    expect(look).toContain('/api/shots/<shotId>/references');
    // תיקון מהיר (שוט אחד, טייק אחד) — כמו היום
    frame(ctx, pid, shots[0].id);
    ctx.db.prepare("UPDATE agent_tasks SET status = 'done'").run();
    const quick = prompt(agent.requestAgentTask(ctx, pid, { kind: 'hf_unlimited', stage: 'images', shotIds: [shots[0].id] }).id);
    expect(quick).toContain('QUICK FIX');
    expect(quick).not.toContain('relevant skills');
  });
});

describe('סבב בדוח איכות', () => {
  it('סבב מפורש נשמר כמו שהוא; בלי סבב (או סבב לא תקין) = הסבב הבא', () => {
    const ctx = makeCtx();
    const p = projectWithBrief(ctx);
    const base = { projectId: p.id, subject: 'final' as const, subjectId: 'm1', passed: true, by: 'test' };
    expect(saveQualityReport(ctx, { ...base, round: 3 }).round).toBe(3);
    expect(saveQualityReport(ctx, base).round).toBe(4);
    expect(saveQualityReport(ctx, { ...base, round: 0 }).round).toBe(5);
    expect(saveQualityReport(ctx, { ...base, round: 1.5 }).round).toBe(6);
  });
});

describe('HTTP', () => {
  it('by לא מתקבל מבחוץ; next עם שם העובד; הדיווח מחזיר מצב; RESULT_JSON בסוף תשובה ארוכה נקרא', async () => {
    const ctx = makeCtx();
    const { pid } = await ready(ctx);
    const app = await buildApp(ctx);
    const t = (await app.inject({ method: 'POST', url: `/api/projects/${pid}/agent`, payload: { kind: 'qa', stage: 'images', by: AUTOPILOT_ACTOR, input: { x: 1 } } })).json();
    expect(t).toMatchObject({ requestedBy: 'אוהד', input: { x: 1 }, autopilotRun: null });
    const next = (await app.inject({ url: '/api/agent/next?worker=pc-1' })).json();
    expect(next).toMatchObject({ id: t.id, status: 'running' });
    expect((await app.inject({ url: '/api/agent/next?worker=pc-1' })).statusCode).toBe(204);
    const beat = (await app.inject({ method: 'POST', url: `/api/agent/${t.id}`, payload: { status: 'running', log: 'בודק', worker: 'pc-1' } })).json();
    expect(beat).toMatchObject({ status: 'running', log: 'בודק', beatAt: expect.any(String) });
    const long = `${'א'.repeat(9000)}\n${line({ passed: 0, failed: 0 })}`;
    const done = (await app.inject({ method: 'POST', url: `/api/agent/${t.id}`, payload: { status: 'done', result: long, worker: 'pc-1' } })).json();
    expect(done).toMatchObject({ status: 'done', data: { passed: 0, failed: 0 } });
    expect(done.result.length).toBe(8000);
    expect(done.result).not.toContain('RESULT_JSON');
  });
});
