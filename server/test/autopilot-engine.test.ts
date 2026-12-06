import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GateError, autoCtx } from '../src/context.js';
import { getProject } from '../src/db/repo.js';
import { requestAgentTask } from '../src/services/agent-tasks.js';
import * as decideMod from '../src/services/autopilot/decide.js';
import * as depsMod from '../src/services/autopilot/deps.js';
import { runWork } from '../src/services/autopilot/deps.js';
import { answerQuestion, autopilotTick, pauseRun, resumeRun, startRun, stopRun } from '../src/services/autopilot/engine.js';
import { actionRows, activeRun, getRun, insertDecision, listDecisions, openDecision, updateRun } from '../src/services/autopilot/store.js';
import type { Decision, QuestionDraft } from '../src/services/autopilot/types.js';
import * as cmd from '../src/workflow/commands.js';
import { savePreflight } from '../src/services/preflight.js';
import { FULL_BRIEF, makeCtx } from './helpers.js';

vi.mock('../src/services/autopilot/decide.js', async (orig) => {
  const real = await orig<typeof import('../src/services/autopilot/decide.js')>();
  return { ...real, decide: vi.fn(real.decide) };
});
vi.mock('../src/services/autopilot/deps.js', async (orig) => {
  const real = await orig<typeof import('../src/services/autopilot/deps.js')>();
  return { ...real, requestHfRun: vi.fn(real.requestHfRun) };
});

type T = ReturnType<typeof makeCtx>;

/** פרויקט מוכן להפקה: אפיון מלא, בלי קריינות (אין צורך בקול), היגספילד */
function readyProject(ctx: T) {
  const p = cmd.createProject(ctx, { name: 'Test — clip', clientName: 'Client', settings: { generator: 'higgsfield' } as never });
  cmd.updateBrief(ctx, p.id, { ...FULL_BRIEF, voiceoverNeeded: false } as never);
  return p.id;
}

const taskStatus = (ctx: T, id: string) => (ctx.db.prepare('SELECT status FROM agent_tasks WHERE id = ?').get(id) as { status: string }).status;

beforeEach(async () => {
  const real = await vi.importActual<typeof import('../src/services/autopilot/decide.js')>('../src/services/autopilot/decide.js');
  vi.mocked(decideMod.decide).mockImplementation(real.decide);
  const realDeps = await vi.importActual<typeof import('../src/services/autopilot/deps.js')>('../src/services/autopilot/deps.js');
  vi.mocked(depsMod.requestHfRun).mockImplementation(realDeps.requestHfRun);
});

describe('autopilot engine: start', () => {
  it('refuses to start with blockers, and creates no run', () => {
    const ctx = makeCtx();
    const p = cmd.createProject(ctx, { name: 'Empty', clientName: 'Client', settings: { generator: 'higgsfield' } as never });
    let err: unknown = null;
    try {
      startRun(ctx, p.id, { by: 'owner' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(GateError);
    expect((err as GateError).statusCode).toBe(422);
    expect(((err as GateError).data?.blockers as string[]).length).toBeGreaterThan(0);
    expect(activeRun(ctx, p.id)).toBeNull();
  });

  it('starts a ready project once (a second start is refused)', () => {
    const ctx = makeCtx();
    const pid = readyProject(ctx);
    const v = startRun(ctx, pid, { by: 'owner' });
    expect(v.run?.status).toBe('running');
    expect(getProject(ctx.db, pid)!.settings.hfRoute).toBe(v.run!.policy.route);
    expect(() => startRun(ctx, pid, { by: 'owner' })).toThrow(GateError);
  });
});

describe('autopilot engine: tick', () => {
  it('one tick performs exactly one action, logged under its key', () => {
    const ctx = makeCtx();
    const pid = readyProject(ctx);
    startRun(ctx, pid, { by: 'owner' });
    const run = activeRun(ctx, pid)!;
    expect(autopilotTick(ctx)).toBe(1);
    const rows = actionRows(ctx, run.id);
    expect(rows.map((r) => r.key)).toEqual(['brief.complete:1']);
    expect(getProject(ctx.db, pid)!.briefCompletedAt).toBeTruthy();
    expect(getRun(ctx, run.id)!.status).toBe('running');
  });

  it('keeps ticking without engine errors and never runs more than one action per tick', () => {
    const ctx = makeCtx();
    const pid = readyProject(ctx);
    startRun(ctx, pid, { by: 'owner' });
    const run = activeRun(ctx, pid)!;
    for (let i = 0; i < 8; i++) {
      const before = actionRows(ctx, run.id).length;
      autopilotTick(ctx);
      expect(actionRows(ctx, run.id).length - before).toBeLessThanOrEqual(1);
      ctx.advance(400);
    }
    const errors = ctx.db.prepare("SELECT message FROM autopilot_log WHERE run_id = ? AND kind = 'error'").all(run.id) as Array<{ message: string }>;
    expect(errors.map((e) => e.message)).toEqual([]);
    const r = getRun(ctx, run.id)!;
    expect(r.state.trace?.length).toBeGreaterThan(0);
    // no paid generation from the engine in tests
    expect(runWork(ctx, run.id).hf).toHaveLength(0);
  });

  it('a decision that repeats a logged key is not dispatched twice; after 5 repeats it asks', () => {
    const ctx = makeCtx();
    const pid = readyProject(ctx);
    startRun(ctx, pid, { by: 'owner' });
    const run = activeRun(ctx, pid)!;
    const fixed: Decision = { type: 'do', step: 'brief', key: 'test.alert:1', message: 'test alert', action: { do: 'alert', text: 'בדיקה' } };
    vi.mocked(decideMod.decide).mockImplementation(() => ({ decision: fixed, trace: [] }));
    const alerts = () => (ctx.db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE dedupe_key LIKE 'attention:%'").get() as { n: number }).n;
    autopilotTick(ctx);
    const after1 = alerts();
    expect(actionRows(ctx, run.id).filter((r) => r.key === 'test.alert:1')).toHaveLength(1);
    for (let i = 0; i < 5; i++) {
      ctx.advance(61);
      autopilotTick(ctx);
    }
    expect(actionRows(ctx, run.id).filter((r) => r.key === 'test.alert:1')).toHaveLength(1);
    const r = getRun(ctx, run.id)!;
    expect(r.question?.key).toBe('stuck:test.alert:1:1');
    expect(r.question?.type).toBe('ops');
    expect(r.question?.deadline).toBeNull();
    // only the stuck question added an alert beyond the action itself
    expect(alerts()).toBeLessThanOrEqual(after1 + 1);
  });
});

describe('autopilot engine: pause / stop', () => {
  it('pause cancels queued work of the run; stop cancels everything and closes the question', () => {
    const ctx = makeCtx();
    const pid = readyProject(ctx);
    startRun(ctx, pid, { by: 'owner' });
    const run = activeRun(ctx, pid)!;
    const t1 = requestAgentTask(autoCtx(ctx, run.id), pid, { kind: 'flight' }) as { id: string };
    expect(runWork(ctx, run.id).agent).toHaveLength(1);
    pauseRun(ctx, pid, 'owner');
    expect(taskStatus(ctx, t1.id)).toBe('cancelled');
    expect(getRun(ctx, run.id)!.status).toBe('paused');
    expect(autopilotTick(ctx)).toBe(0);

    resumeRun(ctx, pid, 'owner');
    const t2 = requestAgentTask(autoCtx(ctx, run.id), pid, { kind: 'flight' }) as { id: string };
    stopRun(ctx, pid, 'operator');
    expect(taskStatus(ctx, t2.id)).toBe('cancelled');
    const w = runWork(ctx, run.id);
    expect([...w.agent, ...w.hf, ...w.edit]).toHaveLength(0);
    const r = getRun(ctx, run.id)!;
    expect(r.status).toBe('stopped');
    expect(r.question).toBeNull();
    expect(openDecision(ctx, run.id)).toBeNull();
    expect(activeRun(ctx, pid)).toBeNull();
  });
});

describe('autopilot engine: answers', () => {
  function ask(ctx: T, pid: string, effects: Record<string, unknown[]>, over: Partial<QuestionDraft> = {}) {
    const run = activeRun(ctx, pid)!;
    const q = {
      key: 'test:q:1',
      type: 'choice' as const,
      step: 'brief' as const,
      stop: null,
      title: 'Test question',
      text: '',
      options: [
        { id: 'bad', label: 'bad' },
        { id: 'good', label: 'good' },
      ],
      recommended: 'good',
      why: '',
      cost: null,
      allowNote: true,
      chips: [],
      items: [],
      link: '',
      deadline: null,
      ...over,
    };
    insertDecision(ctx, run, q, 'brief');
    updateRun(ctx, run.id, { status: 'waiting', waitingFor: 'owner', question: q, state: { ...run.state, effects: effects as never } });
    return run.id;
  }

  it('runs the effects atomically: a failing effect rolls everything back', () => {
    const ctx = makeCtx();
    const pid = readyProject(ctx);
    startRun(ctx, pid, { by: 'owner' });
    const before = activeRun(ctx, pid)!.policy.capCredits;
    const runId = ask(ctx, pid, {
      bad: [{ do: 'policy.set', patch: { capCredits: 123 } }, { do: 'script.approve', versionId: 'nope' }],
      good: [{ do: 'policy.set', patch: { capCredits: 77 } }],
    });
    expect(() => answerQuestion(ctx, pid, { key: 'test:q:1', chosen: 'bad', by: 'owner' })).toThrow();
    let r = getRun(ctx, runId)!;
    expect(r.policy.capCredits).toBe(before);
    expect(r.question?.key).toBe('test:q:1');
    expect(openDecision(ctx, runId)?.key).toBe('test:q:1');
    expect(actionRows(ctx, runId).some((x) => x.key.startsWith('ans:'))).toBe(false);

    // wrong key / unknown option are refused
    expect(() => answerQuestion(ctx, pid, { key: 'other', chosen: 'good', by: 'owner' })).toThrow(GateError);
    expect(() => answerQuestion(ctx, pid, { key: 'test:q:1', chosen: 'zzz', by: 'owner' })).toThrow(GateError);

    answerQuestion(ctx, pid, { key: 'test:q:1', chosen: 'good', by: 'owner' });
    r = getRun(ctx, runId)!;
    expect(r.policy.capCredits).toBe(77);
    expect(r.question).toBeNull();
    expect(r.status).toBe('running');
    const dec = listDecisions(ctx, runId).find((x) => x.key === 'test:q:1')!;
    expect(dec).toMatchObject({ chosen: 'good', by: 'owner', agreed: true });
  });

  it('a protected stop needs explicit owner confirmation, and only the owner answers it (an operator token cannot confirm for him)', () => {
    const ctx = makeCtx();
    const pid = readyProject(ctx);
    startRun(ctx, pid, { by: 'owner' });
    ask(ctx, pid, { good: [] }, { stop: 'final' });
    expect(() => answerQuestion(ctx, pid, { key: 'test:q:1', chosen: 'good', by: 'operator' })).toThrow(/רק הבעלים/);
    expect(() => answerQuestion(ctx, pid, { key: 'test:q:1', chosen: 'good', by: 'operator', ownerConfirmed: true })).toThrow(/רק הבעלים/);
    expect(() => answerQuestion(ctx, pid, { key: 'test:q:1', chosen: 'good', by: 'owner' })).toThrow(/אישור מפורש/);
    answerQuestion(ctx, pid, { key: 'test:q:1', chosen: 'good', by: 'owner', ownerConfirmed: true });
    expect(activeRun(ctx, pid)!.question).toBeNull();
  });

  it('payment questions: an operator cannot answer even with ownerConfirmed', () => {
    const ctx = makeCtx();
    const pid = readyProject(ctx);
    startRun(ctx, pid, { by: 'owner' });
    const runId = ask(ctx, pid, { good: [{ do: 'policy.set', patch: { capCredits: 5000 } }] }, { type: 'payment' });
    expect(() => answerQuestion(ctx, pid, { key: 'test:q:1', chosen: 'good', by: 'operator', ownerConfirmed: true })).toThrow(/רק הבעלים/);
    expect(getRun(ctx, runId)!.policy.capCredits).toBe(0);
  });

  it('an unlocked question whose answer spends, allows an owner-only model or records client approval is owner-only too', () => {
    const ctx = makeCtx();
    const pid = readyProject(ctx);
    startRun(ctx, pid, { by: 'owner' });
    const runId = ask(ctx, pid, {
      bad: [{ do: 'policy.set', patch: { ownerOnlyModels: 'allow' } }],
      caps: [{ do: 'policy.set', patch: { modelCaps: { seedance: 5000 } } }],
      good: [{ do: 'script.client', versionId: 'v-none' }],
    }, { options: [{ id: 'bad', label: 'bad' }, { id: 'caps', label: 'caps' }, { id: 'good', label: 'good' }] });
    expect(() => answerQuestion(ctx, pid, { key: 'test:q:1', chosen: 'bad', by: 'operator' })).toThrow(/רק הבעלים/);
    expect(() => answerQuestion(ctx, pid, { key: 'test:q:1', chosen: 'caps', by: 'operator' })).toThrow(/רק הבעלים/);
    expect(() => answerQuestion(ctx, pid, { key: 'test:q:1', chosen: 'good', by: 'operator' })).toThrow(/רק הבעלים/);
    expect(getRun(ctx, runId)!.policy.modelCaps).toEqual({ seedance: 500, kling: 200, image: 150 });
    answerQuestion(ctx, pid, { key: 'test:q:1', chosen: 'caps', by: 'owner' });
    expect(getRun(ctx, runId)!.policy.modelCaps).toEqual({ seedance: 5000, kling: 200, image: 150 });
  });

  it('a timed-out question is answered only if the current decision is still that same question', () => {
    const ctx = makeCtx();
    const pid = readyProject(ctx);
    startRun(ctx, pid, { by: 'owner' });
    const deadline = new Date(ctx.now().getTime() + 60_000).toISOString();
    const runId = ask(ctx, pid, { bad: [], good: [{ do: 'policy.set', patch: { sfx: false } }] }, { deadline, timed: true } as never);
    const other: Decision = { type: 'ask', step: 'brief', effects: { x: [] }, question: { key: 'test:other:1', type: 'choice', step: 'brief', stop: null, title: 'other', text: '', options: [{ id: 'x', label: 'x' }], recommended: '', why: '', cost: null, allowNote: false, chips: [], items: [], link: '', timed: false } };
    vi.mocked(decideMod.decide).mockImplementation(() => ({ decision: other, trace: [] }));
    ctx.advance(120);
    autopilotTick(ctx);
    let r = getRun(ctx, runId)!;
    expect(r.policy.sfx).toBe(true);
    expect(listDecisions(ctx, runId).find((x) => x.key === 'test:q:1')?.chosen).toBe('superseded');
    expect(r.question?.key).toBe('test:other:1');

    // same question still current → the recommendation runs
    const same = ask(ctx, pid, { bad: [], good: [{ do: 'policy.set', patch: { sfx: false } }] }, { key: 'test:q:2', deadline: new Date(ctx.now().getTime() + 60_000).toISOString(), timed: true } as never);
    const mine: Decision = { type: 'ask', step: 'brief', effects: {}, question: { ...(getRun(ctx, same)!.question as object), deadline: undefined } as never };
    vi.mocked(decideMod.decide).mockImplementation(() => ({ decision: mine, trace: [] }));
    ctx.advance(301);
    autopilotTick(ctx);
    r = getRun(ctx, runId)!;
    expect(r.policy.sfx).toBe(false);
    expect(listDecisions(ctx, runId).find((x) => x.key === 'test:q:2')).toMatchObject({ chosen: 'good', by: 'timeout' });
  });

  it('an images question opened as free (timed) and re-decided as not free: no auto-approve, the deadline is cleared, rechecks in 5 minutes', () => {
    const ctx = makeCtx();
    const pid = readyProject(ctx);
    startRun(ctx, pid, { by: 'owner' });
    const runId = ask(ctx, pid, { bad: [], good: [{ do: 'policy.set', patch: { sfx: false } }] }, { stop: 'images', type: 'gate', deadline: new Date(ctx.now().getTime() + 60_000).toISOString(), timed: true, why: 'בלי תשובה ממשיך להנפשה באנלימיטד' } as never);
    const q = getRun(ctx, runId)!.question!;
    // בינתיים ההמשך התחיל לעלות קרדיטים: אותה שאלה, בלי מועד
    const paid = { ...(q as object), deadline: undefined, timed: false, why: 'מה שבא אחרי עולה קרדיטים, אז מחכים לך' } as never;
    vi.mocked(decideMod.decide).mockImplementation(() => ({ decision: { type: 'ask', step: 'images', effects: { bad: [], good: [] }, question: paid }, trace: [] }));
    ctx.advance(120);
    autopilotTick(ctx);
    const r = getRun(ctx, runId)!;
    expect(r.policy.sfx).toBe(true);
    expect(r.question).toMatchObject({ key: 'test:q:1', deadline: null, timed: false, why: expect.stringContaining('מחכים לך') });
    expect(Date.parse(r.nextTickAt!) - ctx.now().getTime()).toBeGreaterThanOrEqual(299_000);
    expect(listDecisions(ctx, runId).find((x) => x.key === 'test:q:1')?.answeredAt ?? null).toBeNull();
    // ועוד שעה: עדיין מחכה לבעלים
    ctx.advance(3600);
    autopilotTick(ctx);
    expect(getRun(ctx, runId)!.policy.sfx).toBe(true);
    expect(getRun(ctx, runId)!.question?.key).toBe('test:q:1');
  });

  it('pause freezes the deadline of an open question; resume gives a fresh full window instead of answering at once', () => {
    const ctx = makeCtx();
    const pid = readyProject(ctx);
    startRun(ctx, pid, { by: 'owner' });
    const runId = ask(ctx, pid, { bad: [], good: [{ do: 'policy.set', patch: { sfx: false } }] }, { deadline: new Date(ctx.now().getTime() + 60_000).toISOString(), timed: true } as never);
    const q = getRun(ctx, runId)!.question!;
    vi.mocked(decideMod.decide).mockImplementation(() => ({ decision: { type: 'ask', step: 'brief', effects: {}, question: q as never }, trace: [] }));
    pauseRun(ctx, pid, 'owner');
    ctx.advance(2 * 3600);
    resumeRun(ctx, pid, 'owner');
    const r1 = getRun(ctx, runId)!;
    expect(Date.parse(r1.question!.deadline!)).toBeGreaterThan(ctx.now().getTime() + 30 * 60_000);
    autopilotTick(ctx);
    const r2 = getRun(ctx, runId)!;
    expect(r2.question?.key).toBe('test:q:1');
    expect(r2.policy.sfx).toBe(true);
  });
});

describe('autopilot engine: review fixes', () => {
  it('an operator start cannot set money, trust, route or owner-only policy', () => {
    const ctx = makeCtx();
    const pid = readyProject(ctx);
    let err: unknown = null;
    try {
      startRun(ctx, pid, { by: 'operator', policy: { capCredits: 20000, ownerOnlyModels: 'allow' } });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(GateError);
    expect((err as GateError).statusCode).toBe(403);
    expect(activeRun(ctx, pid)).toBeNull();
    const v = startRun(ctx, pid, { by: 'operator', policy: { sfx: false } });
    expect(v.run?.policy).toMatchObject({ capCredits: 0, ownerOnlyModels: 'allow', modelCaps: { seedance: 500, kling: 200, image: 150 }, sfx: false });
    // תקרות למשפחת מודלים — רק הבעלים
    stopRun(ctx, pid, 'operator');
    let err2: unknown = null;
    try {
      startRun(ctx, pid, { by: 'operator', policy: { modelCaps: { seedance: 5000 } } });
    } catch (e) {
      err2 = e;
    }
    expect((err2 as GateError).statusCode).toBe(403);
    expect((err2 as GateError).data).toMatchObject({ fields: ['modelCaps'] });
    expect(getProject(ctx.db, pid)!.settings.generator).toBe('higgsfield');
  });

  it('an operator start cannot turn on the realism pass or set a lipsync ceiling; the owner can', () => {
    const ctx = makeCtx();
    const pid = readyProject(ctx);
    const refused = (policy: Record<string, unknown>) => {
      try {
        startRun(ctx, pid, { by: 'operator', policy });
      } catch (e) {
        return e as GateError;
      }
      throw new Error('ציפינו לסירוב');
    };
    for (const [policy, field] of [
      [{ realismPass: true }, 'realismPass'],
      [{ lipsyncCredits: 50 }, 'lipsyncCredits'],
    ] as const) {
      const e = refused(policy);
      expect(e.statusCode).toBe(403);
      expect(e.data).toMatchObject({ code: 'owner_only' });
      expect(e.data?.fields).toContain(field);
      expect(activeRun(ctx, pid)).toBeNull();
    }
    const v = startRun(ctx, pid, { by: 'owner', policy: { realismPass: true, lipsyncCredits: 50 } });
    expect(v.run?.policy).toMatchObject({ realismPass: true, lipsyncCredits: 50 });
  });

  it('an operator start is refused when the cap rose (video type preset) since the owner last saw it; the owner start is fine', () => {
    const ctx = makeCtx();
    const pid = readyProject(ctx);
    savePreflight(ctx, pid, { answers: { budget_route_deadline: 'credits' } });
    const seen = activeRun(ctx, pid);
    expect(seen).toBeNull();
    // אפיון שנערך מחוץ לשאלות (PUT brief): מודעה ← סרטון מוצר עם דמויות = 1500
    cmd.updateBrief(ctx, pid, { videoType: 'סרטון מוצר' } as never);
    let err: unknown = null;
    try {
      startRun(ctx, pid, { by: 'operator' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(GateError);
    expect((err as GateError).statusCode).toBe(403);
    expect((err as GateError).data).toMatchObject({ code: 'owner_only', fields: ['capCredits'] });
    expect(activeRun(ctx, pid)).toBeNull();
    const v = startRun(ctx, pid, { by: 'owner' });
    expect(v.run?.policy.capCredits).toBe(1500);
    // אחרי שהבעלים הפעיל עם התקרה הזאת, סשן יכול להפעיל שוב עד אליה
    stopRun(ctx, pid, 'owner');
    expect(startRun(ctx, pid, { by: 'operator' }).run?.policy.capCredits).toBe(1500);
  });

  it('an operator start with credits route and no owner-seen cap is refused (cap above 0)', () => {
    const ctx = makeCtx();
    const pid = readyProject(ctx);
    cmd.updateProject(ctx, pid, { settings: { hfRoute: 'credits' } as never });
    expect(() => startRun(ctx, pid, { by: 'operator' })).toThrow(/רק הבעלים/);
  });

  it('a spend refusal (cap) becomes a payment question with the gate amount, not a stuck loop', () => {
    const ctx = makeCtx();
    const pid = readyProject(ctx);
    startRun(ctx, pid, { by: 'owner' });
    const run = activeRun(ctx, pid)!;
    vi.mocked(depsMod.requestHfRun).mockImplementation(() => {
      throw new GateError('יעלה יותר מהתקרה', 409, { code: 'cap', est: 50, spent: 0, cap: 0 });
    });
    const hfDo: Decision = { type: 'do', step: 'animation', key: 'animation.run:1', message: 'הנפשה בקרדיטים', action: { do: 'hf', stage: 'animation', scope: 'all', shotIds: ['s1'] } };
    vi.mocked(decideMod.decide).mockImplementation(() => ({ decision: hfDo, trace: [] }));
    autopilotTick(ctx);
    let r = getRun(ctx, run.id)!;
    expect(r.question).toMatchObject({ key: 'pay:spend:cap:1', type: 'payment', deadline: null, recommended: 'pay' });
    expect(r.question!.options[0].label).toContain('55');
    expect(r.state.errors?.['animation.run:1'] ?? 0).toBe(0);
    // while it is open the engine does not re-decide (no re-ask, no new alert)
    const calls = vi.mocked(decideMod.decide).mock.calls.length;
    ctx.advance(400);
    autopilotTick(ctx);
    expect(vi.mocked(decideMod.decide).mock.calls.length).toBe(calls);
    answerQuestion(ctx, pid, { key: 'pay:spend:cap:1', chosen: 'pay', by: 'owner', ownerConfirmed: true });
    r = getRun(ctx, run.id)!;
    expect(r.policy.capCredits).toBe(55);
  });

  it('a model-family cap refusal becomes an owner payment question: raise that family cap / replace Seedance / pause', () => {
    const ctx = makeCtx();
    const pid = readyProject(ctx);
    startRun(ctx, pid, { by: 'owner' });
    const run = activeRun(ctx, pid)!;
    vi.mocked(depsMod.requestHfRun).mockImplementation(() => {
      throw new GateError('Seedance מעל התקרה', 409, { code: 'family', family: 'seedance', est: 120, spent: 450, cap: 500 });
    });
    const hfDo: Decision = { type: 'do', step: 'animation', key: 'animation.run:1', message: 'הנפשה בקרדיטים', action: { do: 'hf', stage: 'animation', scope: 'all', shotIds: ['s1'] } };
    vi.mocked(decideMod.decide).mockImplementation(() => ({ decision: hfDo, trace: [] }));
    autopilotTick(ctx);
    const q = getRun(ctx, run.id)!.question!;
    expect(q).toMatchObject({ key: 'pay:spend:family:1', type: 'payment', deadline: null, recommended: 'pay' });
    expect(q.options.map((o) => o.id)).toEqual(['pay', 'replace', 'pause']);
    // 1.1 × (450 + 120) = 627 קרדיטים, עם הדולרים
    expect(q.options[0].label).toContain('627');
    expect(q.options[0].label).toContain('$');
    expect(() => answerQuestion(ctx, pid, { key: 'pay:spend:family:1', chosen: 'pay', by: 'operator', ownerConfirmed: true })).toThrow(/רק הבעלים/);
    answerQuestion(ctx, pid, { key: 'pay:spend:family:1', chosen: 'pay', by: 'owner', ownerConfirmed: true });
    const r = getRun(ctx, run.id)!;
    expect(r.policy.modelCaps).toEqual({ seedance: 627, kling: 200, image: 150 });
    // שאר הגבולות לא זזו
    expect(r.policy.capCredits).toBe(run.policy.capCredits);
  });

  it('a Kling family refusal offers raise / pause only, and "replace" on Seedance sets the policy to replace', () => {
    const ctx = makeCtx();
    const pid = readyProject(ctx);
    startRun(ctx, pid, { by: 'owner' });
    const run = activeRun(ctx, pid)!;
    let fam = 'kling';
    vi.mocked(depsMod.requestHfRun).mockImplementation(() => {
      throw new GateError('מעל התקרה', 409, { code: 'family', family: fam, est: 30, spent: 190, cap: 200 });
    });
    const hfDo: Decision = { type: 'do', step: 'animation', key: 'animation.run:1', message: 'הנפשה', action: { do: 'hf', stage: 'animation', scope: 'all', shotIds: ['s1'] } };
    vi.mocked(decideMod.decide).mockImplementation(() => ({ decision: hfDo, trace: [] }));
    autopilotTick(ctx);
    expect(getRun(ctx, run.id)!.question!.options.map((o) => o.id)).toEqual(['pay', 'pause']);
    answerQuestion(ctx, pid, { key: 'pay:spend:family:1', chosen: 'pause', by: 'owner', ownerConfirmed: true });
    expect(getRun(ctx, run.id)!.status).toBe('paused');
    resumeRun(ctx, pid, 'owner');
    fam = 'seedance';
    ctx.advance(200);
    autopilotTick(ctx);
    const q = getRun(ctx, run.id)!.question!;
    expect(q.key).toBe('pay:spend:family:2');
    answerQuestion(ctx, pid, { key: q.key, chosen: 'replace', by: 'owner', ownerConfirmed: true });
    expect(getRun(ctx, run.id)!.policy.ownerOnlyModels).toBe('replace');
  });

  it('a tick that throws every time asks the owner after 3 rounds', () => {
    const ctx = makeCtx();
    const pid = readyProject(ctx);
    startRun(ctx, pid, { by: 'owner' });
    const run = activeRun(ctx, pid)!;
    vi.mocked(decideMod.decide).mockImplementation(() => {
      throw new Error('schema drift');
    });
    for (let i = 0; i < 3; i++) {
      autopilotTick(ctx);
      ctx.advance(121);
    }
    const r = getRun(ctx, run.id)!;
    expect(r.question?.key).toBe('stuck:tick:1');
    expect(r.question?.text).toContain('schema drift');
  });

  it('"retry" on a repeated-key stuck question really re-runs the action under a new key', () => {
    const ctx = makeCtx();
    const pid = readyProject(ctx);
    startRun(ctx, pid, { by: 'owner' });
    const run = activeRun(ctx, pid)!;
    const fixed: Decision = { type: 'do', step: 'brief', key: 'test.alert:1', message: 'test alert', action: { do: 'alert', text: 'בדיקה' } };
    vi.mocked(decideMod.decide).mockImplementation(() => ({ decision: fixed, trace: [] }));
    for (let i = 0; i < 6; i++) {
      autopilotTick(ctx);
      ctx.advance(61);
    }
    expect(getRun(ctx, run.id)!.question?.key).toBe('stuck:test.alert:1:1');
    answerQuestion(ctx, pid, { key: 'stuck:test.alert:1:1', chosen: 'retry', by: 'owner' });
    autopilotTick(ctx);
    expect(actionRows(ctx, run.id).map((x) => x.key)).toContain('test.alert:1:r1');
  });

  it('waiting on a bridge job alerts after 20 minutes when the bridge is offline', () => {
    const ctx = makeCtx();
    const pid = readyProject(ctx);
    startRun(ctx, pid, { by: 'owner' });
    const w: Decision = { type: 'wait', step: 'script', for: 'job', reason: 'ChatGPT כותב תסריט', retrySec: 25, worker: 'gpt' };
    vi.mocked(decideMod.decide).mockImplementation(() => ({ decision: w, trace: [] }));
    const alerts = () => (ctx.db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE dedupe_key LIKE 'attention:%'").get() as { n: number }).n;
    autopilotTick(ctx);
    const before = alerts();
    ctx.advance(21 * 60);
    autopilotTick(ctx);
    expect(alerts()).toBe(before + 1);
    expect(activeRun(ctx, pid)!.state.workerAlert).toBe('gpt');
  });
});
