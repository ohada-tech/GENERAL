import { validateBrief, type PreflightView } from '@apos/shared';
import { describe, expect, it } from 'vitest';
import { GateError, NotFoundError } from '../src/context.js';
import { currentStoryboard, getProject, listScripts, listShots } from '../src/db/repo.js';
import { drain } from '../src/jobs/worker.js';
import { applyPreflight, buildPlan, decisionsText, preflightView, projectPolicy, requestGaps, savePreflight, startAck } from '../src/services/preflight.js';
import { artifactOf } from '../src/services/quality.js';
import { FROM } from '../src/services/preflight-questions.js';
import { capPreset } from '../src/services/preflight-facts.js';
import * as cmd from '../src/workflow/commands.js';
import { FakeTextProvider, FULL_BRIEF, makeCtx } from './helpers.js';

/** ספק עם json: מחזיר את התשובות לפי הסדר (Error = נזרק) */
class JsonFake extends FakeTextProvider {
  replies: unknown[] = [];
  jsonCalls = 0;
  async json<T>(_name: string, _schema: object, _system: string, _user: string) {
    this.jsonCalls++;
    const r = this.replies.shift();
    if (r instanceof Error) throw r;
    return { data: r as T, model: 'fake-json' };
  }
}

type T = ReturnType<typeof makeCtx> & { fake: JsonFake };
const make = (): T => makeCtx(new JsonFake()) as T;
const withVoice = (ctx: T) => ((ctx.providers as unknown as Record<string, unknown>).voice = { isConfigured: () => true });

function project(ctx: T, brief: Record<string, unknown> = {}, o: { name?: string; client?: string; settings?: Record<string, unknown> } = {}) {
  const p = cmd.createProject(ctx, { name: o.name ?? 'סטודיו — סרטון תדמית', clientName: o.client ?? 'Acme Studio', settings: { generator: 'higgsfield', ...o.settings } as never });
  if (Object.keys(brief).length) cmd.updateBrief(ctx, p.id, brief as never);
  return p.id;
}
const q = (v: PreflightView, id: string) => v.questions.find((x) => x.id === id);
const events = (ctx: T, pid: string, type: string) => (ctx.db.prepare('SELECT COUNT(*) AS n FROM events WHERE project_id = ? AND type = ?').get(pid, type) as { n: number }).n;
const jobs = (ctx: T, pid: string) => ctx.db.prepare("SELECT status, result FROM jobs WHERE project_id = ? AND type = 'preflight.gaps' ORDER BY rowid").all(pid) as Array<{ status: string; result: string }>;

function approvedVoice(ctx: T, pid: string, voiceId: string) {
  const at = ctx.now().toISOString();
  ctx.db
    .prepare("INSERT INTO media (id, project_id, kind, status, provider, params, created_at, updated_at) VALUES (?, ?, 'voiceover', 'approved', 'elevenlabs', ?, ?, ?)")
    .run(`m-${voiceId}-${pid}`, pid, JSON.stringify({ voiceId }), at, at);
}

describe('preflight: אפיון כמעט ריק', () => {
  it('כל שדה חובה של האפיון ממופה לשאלה, ורק מה שאין לו ברירת מחדל חובה', () => {
    const ctx = make();
    const pid = project(ctx);
    const v = preflightView(ctx, pid);
    const required = validateBrief(getProject(ctx.db, pid)!.brief).missingRequired.map((m) => m.field);
    for (const field of required) expect(v.questions.some((x) => x.field === field), String(field)).toBe(true);
    expect(v.questions.filter((x) => x.required && !x.answer).map((x) => x.field ?? x.policyKey).sort()).toEqual(['goal', 'keyMessage', 'productOrService', 'targetAudience', 'voiceId'].sort());
    expect(v.requiredLeft).toBe(5);
    expect(v.ready).toBe(false);
    // ברירת מחדל כללית מסומנת ככזו, ומה שנגזר מהשם מסומן כמהאפיון
    expect(q(v, 'market_language_captions.market')).toMatchObject({ default: 'ישראל', defaultFrom: FROM.generic, required: false });
    expect(q(v, 'style_reference.type')).toMatchObject({ default: 'סרטון תדמית', defaultFrom: FROM.brief });
    expect(q(v, 'length_formats')?.default).toBe('45');
    for (const x of v.questions) if (!x.required) expect(x.default, x.id).not.toBe('');
    expect(v.plan.blockers.join(' ')).toContain('חסר באפיון');
    expect(v.plan.blockers.join(' ')).toContain('לא נבחר קול');
    // התצוגה זולה: בלי LLM
    expect(ctx.fake.jsonCalls).toBe(0);
  });

  it('applyPreflight ממלא רק שדות חובה חסרים שיש להם ברירת מחדל, מסמן אותם, ולא דורס כלום בהרצה שנייה', () => {
    const ctx = make();
    const pid = project(ctx, { goal: 'לידים מבעלי עסקים', targetAudience: 'בעלי עסקים קטנים' });
    const r = applyPreflight(ctx, pid);
    const b = getProject(ctx.db, pid)!.brief;
    expect(r.filled).toContain('targetMarket');
    expect(b.targetMarket).toBe('ישראל');
    expect(b.language).toBe('עברית');
    expect(b.cta).toBe('השאירו פרטים ונחזור אליכם');
    expect(b.goal).toBe('לידים מבעלי עסקים');
    expect(b.aiFilled).toEqual(expect.arrayContaining(['targetMarket', 'language', 'cta']));
    expect(b.productOrService).toBe('');
    const again = applyPreflight(ctx, pid);
    expect(again.filled).toEqual([]);
  });
});

describe('preflight: אפיון מלא', () => {
  it('נשאר רק הקול; אחרי בחירה הוא מוכן, והמחשב הכבוי הוא אזהרה בלבד', () => {
    const ctx = make();
    withVoice(ctx);
    const pid = project(ctx, FULL_BRIEF);
    let v = preflightView(ctx, pid);
    // שדה מלא לא נשאל שוב; נשארים רק שדות רשות ריקים, עם ברירת מחדל
    expect(v.questions.filter((x) => x.field && x.stage === 'brief').map((x) => x.field).sort()).toEqual(['constraints', 'cta', 'website']);
    expect(v.requiredLeft).toBe(1);
    expect(q(v, 'voice')).toMatchObject({ format: 'voice', required: true, answer: '', default: '' });
    v = savePreflight(ctx, pid, { answers: { voice: 'voiceAbc123' } });
    expect(v.requiredLeft).toBe(0);
    expect(getProject(ctx.db, pid)!.settings.elevenVoiceId).toBe('voiceAbc123');
    expect(v.plan.blockers).toEqual([]);
    expect(v.ready).toBe(true);
    expect(v.plan.warnings.join(' ')).toContain('לא מחוברים עכשיו במחשב');
    expect(v.plan.steps.map((s) => s.key)).toEqual(['brief', 'concept', 'script', 'voice', 'storyboard', 'look', 'images', 'animation', 'lipsync', 'motion', 'sound', 'edit', 'qa', 'review']);
    expect(v.plan.credits).toBe(0);
    expect(projectPolicy(ctx, pid).voiceId).toBe('voiceAbc123');
  });

  it('תשובה לשאלת אפיון עוברת דרך updateBrief, ושינוי בינתיים לא נדרס', () => {
    const ctx = make();
    const pid = project(ctx, { ...FULL_BRIEF, goal: '' });
    savePreflight(ctx, pid, { answers: { 'goal_cta.goal': 'הרשמות לניסיון' } });
    expect(getProject(ctx.db, pid)!.brief.goal).toBe('הרשמות לניסיון');
    const ev = ctx.db.prepare("SELECT message FROM events WHERE project_id = ? AND type = 'brief.updated' ORDER BY rowid DESC LIMIT 1").get(pid) as { message: string };
    expect(ev.message).toBe('תשובות לשאלות המקדימות');
    cmd.updateBrief(ctx, pid, { goal: 'מכירות' });
    expect(() => savePreflight(ctx, pid, { answers: { 'goal_cta.goal': 'לידים' }, base: { 'goal_cta.goal': 'הרשמות לניסיון' } })).toThrow();
    expect(getProject(ctx.db, pid)!.brief.goal).toBe('מכירות');
  });
});

describe('preflight: לקוח חוזר', () => {
  function setup() {
    const ctx = make();
    const prev = project(ctx, { ...FULL_BRIEF, goal: 'לידים', cta: 'השאירו פרטים ונחזור אליכם היום' }, { name: 'קודם — מודעה', client: 'Acme  Studio' });
    savePreflight(ctx, prev, { answers: { market_language_captions: 'on', gates_and_client: '3', 'budget_route_deadline': 'credits', 'budget_route_deadline.cap': '1125' } });
    approvedVoice(ctx, prev, 'voicePrev01');
    cmd.markDelivered(ctx, prev, { note: 'אושר' });
    // פרויקט של אותו לקוח שלא נמסר לא נחשב
    const open = project(ctx, { ...FULL_BRIEF, cta: 'נוסח שלא אושר' }, { name: 'פתוח — מודעה', client: 'Acme Studio' });
    savePreflight(ctx, open, { answers: { market_language_captions: 'off' } });
    const pid = project(ctx, { ...FULL_BRIEF, goal: 'לידים מעסקים' }, { name: 'חדש — מודעה', client: ' acme studio ' });
    return { ctx, prev, pid };
  }

  it('ה-CTA והכתוביות עוברים מהסרטון שנמסר, ומסומנים כך', () => {
    const { ctx, pid } = setup();
    const v = preflightView(ctx, pid);
    expect(q(v, 'goal_cta')).toMatchObject({ default: 'השאירו פרטים ונחזור אליכם היום', defaultFrom: FROM.previous, answer: '' });
    expect(v.policy.captions).toBe('on');
    expect(q(v, 'market_language_captions')).toMatchObject({ default: 'on', defaultFrom: FROM.previous, answer: '' });
  });

  it('כסף, תחנות וקול לא עוברים בשקט מהסרטון הקודם', () => {
    const { ctx, pid } = setup();
    const v = preflightView(ctx, pid);
    expect(v.policy.trust).toBe(2);
    expect(v.policy.route).toBe('unlimited');
    expect(v.policy.capCredits).toBe(0);
    const voice = q(v, 'voice')!;
    expect(voice.options.map((o) => o.id)).toContain('voicePrev01');
    expect(voice.options.find((o) => o.id === 'voicePrev01')!.label).toContain('הסרטון הקודם');
    expect(voice).toMatchObject({ required: true, answer: '' });
    expect(projectPolicy(ctx, pid).voiceId).toBe('');
  });

  it('מטרה אחרת: ה-CTA הקודם לא עובר', () => {
    const { ctx, pid } = setup();
    cmd.updateBrief(ctx, pid, { goal: 'הורדות של האפליקציה' });
    const v = preflightView(ctx, pid);
    expect(q(v, 'goal_cta')).toMatchObject({ default: 'הורידו את האפליקציה', defaultFrom: FROM.generic });
  });
});

describe('preflight: קול', () => {
  it('בלי קולות מוכרים: שאלת חובה בלי אפשרויות, וחוסם', () => {
    const ctx = make();
    withVoice(ctx);
    const pid = project(ctx, FULL_BRIEF);
    const v = preflightView(ctx, pid);
    expect(q(v, 'voice')).toMatchObject({ options: [], required: true, default: '' });
    expect(v.plan.blockers).toEqual(['לא נבחר קול לקריינות']);
  });

  it('בלי קריינות אין שאלת קול ואין חוסם', () => {
    const ctx = make();
    const pid = project(ctx, { ...FULL_BRIEF, voiceoverNeeded: false });
    const v = preflightView(ctx, pid);
    expect(q(v, 'voice')).toBeUndefined();
    expect(v.plan.blockers).toEqual([]);
    expect(v.ready).toBe(true);
  });

  it('קול פסול לא מוצג ולא נשמר', () => {
    const ctx = make();
    withVoice(ctx);
    ctx.db.prepare("INSERT INTO dna_docs (key, content, updated_at) VALUES ('defaults', ?, ?)").run(JSON.stringify({ answers: { 'voice.banned': 'voiceBad01' } }), ctx.now().toISOString());
    const pid = project(ctx, FULL_BRIEF);
    approvedVoice(ctx, project(ctx, {}, { name: 'אחר' }), 'voiceBad01');
    expect(q(preflightView(ctx, pid), 'voice')!.options.map((o) => o.id)).not.toContain('voiceBad01');
    expect(() => savePreflight(ctx, pid, { answers: { voice: 'voiceBad01' } })).toThrow(/פסולים/);
  });
});

describe('preflight: מסלול, תקרה ותוכנית', () => {
  it('קרדיטים: התקרה לפי סוג הסרטון היא ברירת המחדל; תקרה בדולרים נשמרת בקרדיטים וגוברת; תקרה מתחת למינימום חוסמת', () => {
    const ctx = make();
    withVoice(ctx);
    const pid = project(ctx, FULL_BRIEF);
    let v = savePreflight(ctx, pid, { answers: { voice: 'voiceAbc123', budget_route_deadline: 'credits' } });
    expect(getProject(ctx.db, pid)!.settings.hfRoute).toBe('credits');
    // מודעה ב-Kling בלי Seedance ובלי ליפסינק: 400 קרדיטים
    expect(q(v, 'budget_route_deadline.cap')).toMatchObject({ required: false, answer: '', default: '400', defaultFrom: 'לפי סוג הסרטון: מודעה ב-Kling' });
    expect(v.policy.capCredits).toBe(400);
    expect(v.plan.capPreset).toMatchObject({ id: 'ad_kling', credits: 400, label: 'מודעה ב-Kling', applied: true });
    expect(v.plan.blockers).not.toContain('מסלול קרדיטים בלי תקרה. כותבים עד כמה מותר להוציא');
    expect(v.plan.credits).toBeGreaterThan(0);
    expect(v.plan.usd).toBeCloseTo(v.plan.credits * 0.04, 1);
    v = savePreflight(ctx, pid, { answers: { 'budget_route_deadline.cap': '$30' } });
    expect(v.policy.capCredits).toBe(750);
    expect(v.plan.capPreset?.applied).toBe(false);
    expect(v.plan.blockers).toEqual([]);
    expect(v.ready).toBe(true);
    v = savePreflight(ctx, pid, { answers: { 'budget_route_deadline.cap': '10' } });
    expect(v.plan.blockers.join(' ')).toContain('גם בלי אף חזרה');
    expect(v.plan.overCap).toBe(true);
  });

  it('אנלימיטד עם תקרה 0: לא חוסם, ושלב ההנפשה אומר שזה לא הוכח', () => {
    const ctx = make();
    const pid = project(ctx, { ...FULL_BRIEF, voiceoverNeeded: false });
    const plan = buildPlan(ctx, pid);
    expect(plan.blockers).toEqual([]);
    expect(plan.credits).toBe(0);
    expect(plan.steps.find((s) => s.key === 'animation')!.what).toContain('עוד לא הוכחה');
    expect(plan.steps.find((s) => s.key === 'images')!.needsPc).toBe(true);
  });

  it('מחולל שאינו היגספילד, ותוכן הדגמה, חוסמים', () => {
    const ctx = make();
    const pid = project(ctx, { ...FULL_BRIEF, voiceoverNeeded: false }, { settings: { generator: 'kie', textProvider: 'demo' } });
    const b = buildPlan(ctx, pid).blockers.join(' | ');
    expect(b).toContain('היגספילד');
    expect(b).toContain('הדגמה');
  });

  it('סטורי בורד קיים: שוט ידני מופיע כאזהרה עם המספר, ושוט Seedance מוצג בשאלה ובאזהרה', async () => {
    const ctx = make();
    withVoice(ctx);
    const pid = project(ctx, FULL_BRIEF, { settings: { hfRoute: 'credits' } });
    cmd.completeBrief(ctx, pid);
    await drain(ctx);
    const v1 = listScripts(ctx.db, pid)[0];
    cmd.approveScriptInternal(ctx, v1.id);
    cmd.recordClientApproval(ctx, v1.id, { approvedBy: 'לקוח' });
    await drain(ctx);
    const shots = listShots(ctx.db, currentStoryboard(ctx.db, pid)!.id);
    expect(shots.length).toBeGreaterThan(2);
    cmd.updateShot(ctx, shots[0].id, { imageModel: 'ידני / אחר', animationModel: 'ידני / אחר' });
    cmd.updateShot(ctx, shots[1].id, { animationModel: 'Seedance 2.0' });
    const v = preflightView(ctx, pid);
    expect(v.plan.shots).toBe(shots.length);
    expect(v.plan.warnings.join(' ')).toContain(`שוט ${shots[0].number} צריך חומר ממך`);
    expect(v.plan.warnings.join(' ')).toContain('Seedance');
    expect(q(v, 'budget_route_deadline.models')!.q).toContain(String(shots[1].number));
    expect(v.policy.ownerOnlyModels).toBe('allow');
    expect(v.plan.warnings.join(' ')).toContain('עד 500 קרדיטים ($20.00) על Seedance');
    // שוט Seedance בהפקה: התקרה לפי סוג עולה למודעה עם Seedance
    expect(v.plan.capPreset).toMatchObject({ id: 'ad_seedance', credits: 750, applied: true });
    expect(v.policy.capCredits).toBe(750);
    const asked = savePreflight(ctx, pid, { answers: { 'budget_route_deadline.models': 'ask' } });
    expect(asked.policy.ownerOnlyModels).toBe('ask');
    expect(asked.plan.warnings.join(' ')).toContain('המערכת תעצור ותשאל');
  });
});

describe('preflight: רמת אמון 3', () => {
  it('startAck ריק ברמות 1 ו-2, ומפרט את הוויתורים ברמה 3', () => {
    const ctx = make();
    const pid = project(ctx, FULL_BRIEF);
    expect(startAck(ctx, pid)).toEqual([]);
    savePreflight(ctx, pid, { answers: { gates_and_client: '3', budget_route_deadline: 'credits', 'budget_route_deadline.cap': '750' } });
    const ack = startAck(ctx, pid);
    expect(ack.length).toBeGreaterThanOrEqual(4);
    expect(ack.join(' ')).toContain('הסטורי בורד');
    expect(ack.join(' ')).toContain('750 קרדיטים');
    expect(ack.join(' ')).toContain('הקריינות');
    expect(startAck(ctx, pid, { ...projectPolicy(ctx, pid), trust: 2 })).toEqual([]);
    // מדיניות שנשלחת במפורש גוברת
    expect(startAck(ctx, pid, { ...projectPolicy(ctx, pid), clientApproval: 'skip' }).join(' ')).toContain('בלי שהלקוח אישר');
  });
});

describe('preflight: שמירה', () => {
  it('אותה שמירה פעמיים: אירוע אחד ועדכון אפיון אחד', () => {
    const ctx = make();
    const pid = project(ctx, { ...FULL_BRIEF, cta: '' });
    const input = { answers: { goal_cta: 'קבעו שיחת היכרות', people_casting: 'new1,talk', 'style_reference.never': 'בלי חיוכי סטוק' } };
    savePreflight(ctx, pid, input);
    const briefEvents = events(ctx, pid, 'brief.updated');
    savePreflight(ctx, pid, input);
    savePreflight(ctx, pid, { answers: { people_casting: 'talk,new1' } });
    expect(events(ctx, pid, 'preflight.saved')).toBe(1);
    expect(events(ctx, pid, 'brief.updated')).toBe(briefEvents);
    expect(getProject(ctx.db, pid)!.brief.cta).toBe('קבעו שיחת היכרות');
  });

  it('טופס ששולח את כל המדיניות לא הופך ברירות מחדל להחלטות', () => {
    const ctx = make();
    const pid = project(ctx, FULL_BRIEF);
    const before = preflightView(ctx, pid);
    const v = savePreflight(ctx, pid, { policy: { ...before.policy } });
    expect(v.answered).toBe(before.answered);
    expect(events(ctx, pid, 'preflight.saved')).toBe(0);
    expect(ctx.db.prepare('SELECT 1 FROM preflight WHERE project_id = ?').get(pid)).toBeUndefined();
  });

  it('מזהים ומפתחות לא מוכרים נזרקים בשקט; ערך לא תקין נדחה בהסבר', () => {
    const ctx = make();
    const pid = project(ctx, FULL_BRIEF);
    const v = savePreflight(ctx, pid, { answers: { 'no.such.question': 'x', 'gap-unknown': 'y' }, policy: { bogus: 1 } as never });
    expect(v.answered).toBe(preflightView(ctx, pid).answered);
    expect(events(ctx, pid, 'preflight.saved')).toBe(0);
    expect(() => savePreflight(ctx, pid, { answers: { length_formats: '20 עד 30' } })).toThrow(/מספר אחד/);
    expect(() => savePreflight(ctx, pid, { answers: { gates_and_client: '7' } })).toThrow();
    expect(() => savePreflight(ctx, pid, { answers: { locked_assets: 'none,product' } })).toThrow();
  });

  it('פרויקט לא קיים', () => {
    const ctx = make();
    expect(() => preflightView(ctx, 'nope')).toThrow(NotFoundError);
    expect(() => savePreflight(ctx, 'nope', { answers: {} })).toThrow(NotFoundError);
    expect(decisionsText(ctx, 'nope')).toBe('');
    expect(projectPolicy(ctx, 'nope').trust).toBe(2);
    expect(requestGaps(ctx, 'nope')).toEqual({ jobId: null });
  });

  it('שינוי ידני של המסלול בהגדרות אחרי השמירה גובר על מה שנשמר', () => {
    const ctx = make();
    const pid = project(ctx, FULL_BRIEF);
    savePreflight(ctx, pid, { answers: { budget_route_deadline: 'credits', 'budget_route_deadline.cap': '750' } });
    expect(projectPolicy(ctx, pid).route).toBe('credits');
    cmd.updateProject(ctx, pid, { settings: { hfRoute: 'unlimited' } });
    expect(projectPolicy(ctx, pid).route).toBe('unlimited');
    expect(projectPolicy(ctx, pid).capCredits).toBe(750);
  });

  it('decisionsText: רק החלטות יצירתיות שנענו, בלי ברירות מחדל ובלי שדות אפיון', () => {
    const ctx = make();
    const pid = project(ctx, FULL_BRIEF);
    expect(decisionsText(ctx, pid)).toBe('');
    savePreflight(ctx, pid, { answers: { people_casting: 'new1', 'style_reference.never': 'בלי חיוכי סטוק', 'goal_cta.endcard': 'לוגו ומספר טלפון', goal_cta: 'הירשמו היום' } });
    const d = decisionsText(ctx, pid);
    expect(d).toContain('Casting: new casting, 1 character');
    expect(d).toContain('Must never happen: בלי חיוכי סטוק');
    expect(d).toContain('End card text (exact): לוגו ומספר טלפון');
    expect(d).not.toContain('הירשמו היום');
    expect(d.split('\n').length).toBe(3);
  });
});

describe('preflight.gaps', () => {
  const good = (n: number) => ({ questions: Array.from({ length: n }, (_, i) => ({ q: `שאלה מספר ${i + 1} על הסרטון הזה בדיוק`, why: 'משנה את הסרט', assume: 'הנחה בטוחה' })) });

  it('בלי ספק: לא נוצר ג׳וב', () => {
    const ctx = make();
    const pid = project(ctx, FULL_BRIEF);
    const text = ctx.providers.text as unknown as Record<string, unknown>;
    delete text.claude;
    delete text.openai;
    expect(requestGaps(ctx, pid)).toEqual({ jobId: null });
    expect(jobs(ctx, pid)).toEqual([]);
  });

  it('תשובה פגומה: הג׳וב לא נופל, שום שאלה לא נשמרת, והתוכנית אומרת שלא נבדק', async () => {
    const ctx = make();
    const pid = project(ctx, FULL_BRIEF);
    ctx.fake.replies = [{ questions: 'oops' }, { questions: [{ q: 'x' }] }];
    expect(requestGaps(ctx, pid).jobId).toBeTruthy();
    await drain(ctx);
    expect(jobs(ctx, pid).map((j) => j.status)).toEqual(['succeeded']);
    const v = preflightView(ctx, pid);
    expect(v.questions.filter((x) => x.stage === 'gap')).toEqual([]);
    expect(v.gapsAt).toBeNull();
    expect(v.plan.warnings.join(' ')).toContain('השאלות מהאפיון לא נבדקו');
    // אפשר לנסות שוב
    ctx.fake.replies = [new Error('timeout')];
    expect(requestGaps(ctx, pid).jobId).toBeTruthy();
    await drain(ctx);
    expect(jobs(ctx, pid).map((j) => j.status)).toEqual(['succeeded', 'succeeded']);
  });

  it('עד 6 שאלות, בלי כפילות לבנק, תשובה נכנסת להחלטות, ואותו אפיון לא נבדק פעמיים', async () => {
    const ctx = make();
    const pid = project(ctx, FULL_BRIEF);
    const dup = { q: 'מה הצופה צריך לעשות בסוף, ובאיזה נוסח מדויק?', why: 'x', assume: 'y' };
    ctx.fake.replies = [{ questions: [dup, ...good(8).questions] }];
    requestGaps(ctx, pid);
    await drain(ctx);
    let v = preflightView(ctx, pid);
    const gaps = v.questions.filter((x) => x.stage === 'gap');
    expect(gaps.length).toBe(6);
    expect(gaps.some((g) => g.q === dup.q)).toBe(false);
    expect(gaps[0]).toMatchObject({ source: 'ai', required: false, default: 'הנחה בטוחה', defaultFrom: FROM.assume });
    expect(gaps[0].id).toBe(`gap-${artifactOf(gaps[0].q)}`);
    expect(v.gapsAt).toBeTruthy();
    v = savePreflight(ctx, pid, { answers: { [gaps[0].id]: 'כן, עם הלוגו' } });
    expect(decisionsText(ctx, pid)).toContain(`${gaps[0].q} → כן, עם הלוגו`);
    // תשובה לשאלה שעלתה לא פותחת סבב חדש
    expect(requestGaps(ctx, pid)).toEqual({ jobId: null });
    // שינוי באפיון כן; השאלה שנענתה נשמרת, ומה שלא נענה מתחלף
    cmd.updateBrief(ctx, pid, { keyMessage: 'מסר חדש לגמרי' });
    ctx.fake.replies = [{ questions: [] }];
    expect(requestGaps(ctx, pid).jobId).toBeTruthy();
    await drain(ctx);
    v = preflightView(ctx, pid);
    expect(v.questions.filter((x) => x.stage === 'gap').map((x) => x.id)).toEqual([gaps[0].id]);
  });

  it('ג׳וב פעיל לא משוכפל', () => {
    const ctx = make();
    const pid = project(ctx, FULL_BRIEF);
    const a = requestGaps(ctx, pid).jobId;
    expect(requestGaps(ctx, pid).jobId).toBe(a);
    expect(preflightView(ctx, pid).gapsRunning).toBe(true);
  });
});

describe('preflight: תקרה לפי סוג הסרטון', () => {
  const proj = (brief: Record<string, string>, name = 'Test — clip') => ({ name, brief: { ...FULL_BRIEF, videoType: 'מודעה ממומנת', visualStyle: 'ריאליסטי', notes: '', ...brief } }) as never;
  const work = (shots: Array<{ seedance?: boolean; lipsync?: boolean }> = []) => ({ shots }) as never;
  it('מודעה ב-Kling 400 · עם Seedance 750 · ליפסינק עם Seedance 800 · אפליקציה וקולנוע 1000 · מוצר עם דמות 1500', () => {
    expect(capPreset(proj({}), work([{}]), {})).toMatchObject({ id: 'ad_kling', credits: 400 });
    expect(capPreset(proj({}), work([{}, { seedance: true }]), {})).toMatchObject({ id: 'ad_seedance', credits: 750, why: expect.stringContaining('Seedance') });
    expect(capPreset(proj({}), work([{ seedance: true, lipsync: true }]), {})).toMatchObject({ id: 'lipsync_seedance', credits: 800 });
    // ליפסינק מהאפיון, בלי Seedance — עדיין מודעה ב-Kling
    expect(capPreset(proj({ notes: 'ליפסינק לדמות' }), work([{}]), {})).toMatchObject({ id: 'ad_kling' });
    expect(capPreset(proj({ notes: 'ליפסינק לדמות' }), work([{ seedance: true }]), {})).toMatchObject({ id: 'lipsync_seedance' });
    expect(capPreset(proj({ videoType: 'סרטון אפליקציה', visualStyle: 'קולנועי' }), work([{ seedance: true }]), {})).toMatchObject({ id: 'app_cinematic', credits: 1000 });
    expect(capPreset(proj({ videoType: 'סרטון מוצר' }), work([{ seedance: true }]), {})).toMatchObject({ id: 'product_character', credits: 1500, why: expect.stringContaining('עם דמויות') });
    // מוצר בלי אנשים — לא "מוצר עם דמות"
    expect(capPreset(proj({ videoType: 'סרטון מוצר' }), work([{}]), { people_casting: 'none' })).toMatchObject({ id: 'ad_kling' });
  });

  it('סשן (operator) לא מעלה את התקרה בעקיפין: שינוי סוג הסרטון שמעלה את התקרה לפי סוג נדחה ומתגלגל אחורה', () => {
    const ctx = make();
    withVoice(ctx);
    const pid = project(ctx, FULL_BRIEF);
    expect(savePreflight(ctx, pid, { answers: { voice: 'voiceAbc123', budget_route_deadline: 'credits' } }).policy.capCredits).toBe(400);
    let err: unknown = null;
    try {
      savePreflight(ctx, pid, { answers: { 'style_reference.type': 'סרטון מוצר' } }, 'operator');
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(GateError);
    expect((err as GateError).statusCode).toBe(403);
    expect((err as GateError).data).toMatchObject({ code: 'owner_only', fields: ['capCredits'] });
    expect(getProject(ctx.db, pid)!.brief.videoType).toBe(FULL_BRIEF.videoType);
    expect(projectPolicy(ctx, pid).capCredits).toBe(400);
    // הבעלים — מותר, והתקרה החדשה היא זו שהוא ראה
    expect(savePreflight(ctx, pid, { answers: { 'style_reference.type': 'סרטון מוצר' } }).policy.capCredits).toBe(1500);
  });

  it('תקרת ברירת מחדל של הסטודיו נמוכה מהתקרה לפי סוג: היא בתוקף, והתוכנית מציגה את שתיהן', () => {
    const ctx = make();
    ctx.db.prepare("INSERT INTO dna_docs (key, content, updated_at) VALUES ('defaults', ?, ?)").run(JSON.stringify({ answers: {}, policy: { capCredits: 300 } }), ctx.now().toISOString());
    const pid = project(ctx, { ...FULL_BRIEF, videoType: 'סרטון מוצר', voiceoverNeeded: false }, { settings: { hfRoute: 'credits' } });
    const v = preflightView(ctx, pid);
    expect(v.policy.route).toBe('credits');
    expect(v.policy.capCredits).toBe(300);
    expect(v.plan.capPreset).toMatchObject({ id: 'product_character', credits: 1500, studioCap: 300, applied: true });
    // תקרת סטודיו גבוהה מהסוג: הסוג בתוקף
    ctx.db.prepare("UPDATE dna_docs SET content = ? WHERE key = 'defaults'").run(JSON.stringify({ answers: {}, policy: { capCredits: 5000 } }));
    expect(projectPolicy(ctx, pid).capCredits).toBe(1500);
  });

  it('באנלימיטד התקרה לא מתמלאת מהסוג (נשארת 0, בלי הגבלה מצד המסלול), והתוכנית מסמנת שלא הוחלה', () => {
    const ctx = make();
    const pid = project(ctx, { ...FULL_BRIEF, voiceoverNeeded: false });
    const v = preflightView(ctx, pid);
    expect(v.policy.route).toBe('unlimited');
    expect(v.policy.capCredits).toBe(0);
    expect(v.plan.capPreset).toMatchObject({ id: 'ad_kling', applied: false });
  });
});
