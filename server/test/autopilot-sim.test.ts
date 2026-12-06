/**
 * הפקה מלאה מדומה על הפקודות האמיתיות: ChatGPT, ElevenLabs והעובדים במחשב מזויפים (בלי רשת ובלי קרדיטים),
 * השעון מתקדם ביד. בודק כמה פעמים הטייס עוצר לשאול בכל רמת אמון, ואת כללי הקבלה של המנוע.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { QA_RUBRIC, autopilotPolicySchema, type AutopilotQuestion, type QaCriterion } from '@apos/shared';
import { AUTOPILOT_ACTOR, GateError, autoCtx } from '../src/context.js';
import { openDb } from '../src/db/db.js';
import { currentStoryboard, getProject, listMedia, listShots } from '../src/db/repo.js';
import { MIGRATIONS } from '../src/db/schema.js';
import { drain } from '../src/jobs/worker.js';
import { nextTask, reportTask, requestAgentTask } from '../src/services/agent-tasks.js';
import { runWork } from '../src/services/autopilot/deps.js';
import { answerQuestion, autopilotTick, pauseRun, resumeRun, startRun, stopRun } from '../src/services/autopilot/engine.js';
import { actionRows, addLog, getRun, lastRun, listDecisions, updateRun } from '../src/services/autopilot/store.js';
import { dnaChecks } from '../src/services/dna.js';
import { linkEditMedia, nextEdit, reportEdit } from '../src/services/edit-plan.js';
import { guardSpend } from '../src/services/hf-ledger.js';
import { nextHfRun, requestHfRun } from '../src/services/hf-runs.js';
import { startAck } from '../src/services/preflight.js';
import { beat } from '../src/services/worker-beats.js';
import * as cmd from '../src/workflow/commands.js';
import { enqueueJob } from '../src/workflow/queue.js';
import { addExternalMedia, approveStage, latestMedia, setMediaQa } from '../src/workflow/production.js';
import { BRIEFS, TIGHT_SCRIPT } from './fixtures/creative-cases.js';
import { makeCtx, sampleMedia } from './helpers.js';

/** תסריט קצר: מספרים בספרות, קריינות שמתאימה ל-25 שניות */
const SIM_SCRIPT = {
  ...TIGHT_SCRIPT,
  scenes: TIGHT_SCRIPT.scenes.map((sc, i) => ({
    ...sc,
    narration: sc.narration.replace('שלוש שיחות', '3 שיחות').replace('עשר דקות', '10 דקות').replace('באחת עשרה בלילה', 'ב-11 בלילה').replace('ארבעה עשר יום', '14 יום'),
    estDurationSec: [4, 4, 5, 4, 4, 4][i],
  })),
};
const ACTIONS = [
  'Scissors and a comb rest on a wooden counter while a phone screen lights up',
  'An empty barber chair turns slowly by the shop window',
  'A phone on the counter shows a simple booking website being built',
  'A balcony table at night with a phone showing a booking button',
  'A paper calendar on the wall filled with neat booking notes',
  'A phone frame on a clean white background with the website inside',
];
const MOVES = ['Camera tracking left alongside the action', 'Camera tilts up slowly to reveal the space', 'Camera pans right across the room'];

const CRIT = ['originality', 'relevance', 'stopScroll', 'persuasion', 'differentiation', 'feasibility'];
const qaPass = () => ({
  scores: Object.fromEntries((Object.keys(QA_RUBRIC) as QaCriterion[]).map((k) => [k, { score: Math.ceil(QA_RUBRIC[k].max * 0.9), evidence: 'ציטוט מהתסריט' }])),
  detectors: {},
  critical: [],
  unsupportedClaims: [],
  failStage: 'none',
  fixes: [],
});
/** ChatGPT מזויף (בלי רשת): כיוונים, דירוג, תסריט ובדיקה */
function fakeGpt(over: Record<string, unknown> = {}) {
  const calls: string[] = [];
  let round = 0;
  return {
    id: 'openai',
    label: 'ChatGPT',
    isDemo: false,
    calls,
    isConfigured: () => true,
    generateScript: async () => {
      throw new Error('not expected');
    },
    reviseScript: async () => {
      throw new Error('not expected');
    },
    generateStoryboard: async () => {
      throw new Error('not expected');
    },
    async text(_system: string, _user: string) {
      calls.push('text');
      return { text: 'title', model: 'gpt-fake' };
    },
    async json<T>(name: string) {
      calls.push(name);
      const r = (data: unknown) => ({ data: data as T, model: 'gpt-fake' });
      if (name in over) return r(structuredClone(over[name]));
      switch (name) {
        case 'product_intel':
          return r({ audience: 'a', problem: 'p', desire: 'd', whatItDoes: 'w', advantage: 'a', proofs: [], offer: 'o', action: 'x', limits: '', facts: ['f'], assumptions: ['h'], openQuestions: [] });
        case 'concepts': {
          round++;
          const c = (t: string) => ({ title: `${t}${round}`, idea: `idea ${t}${round}`, insight: 'i', hook: 'h', tension: 't', productRole: 'p', promise: 'pr', standout: 's' });
          return r({ concepts: [c('A'), c('B'), c('C')] });
        }
        case 'concept_selection':
          return r({ evaluations: [8, 9, 7].map((v, index) => ({ index, scores: Object.fromEntries(CRIT.map((k) => [k, v])), verdict: 'נימוק' })) });
        case 'script':
          return r(structuredClone(SIM_SCRIPT));
        case 'script_qa':
          return r(qaPass());
        case 'storyboard_qa':
          return r({ score: 90, summary: 'sim judge ok', criteria: [], issues: [] });
        default:
          throw new Error(`unexpected call: ${name}`);
      }
    },
  };
}

/** מדידת קובץ הקריינות (בשרת: ffmpeg): כאן לפי מספר המילים של הטייק האחרון */
const voiceState = vi.hoisted(() => ({ words: 0 }));
vi.mock('../src/services/voice-audio.js', async (orig) => ({
  ...(await orig<typeof import('../src/services/voice-audio.js')>()),
  analyzeVoice: async () => ({ durationSec: 0.3 + voiceState.words * 0.45 + 0.6, silences: [], tail: 'ok', tailMs: 400 }),
}));

type T = ReturnType<typeof makeCtx>;
const bare = (s: string) => s.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}%]+$/gu, '');

function withVoice(ctx: T) {
  (ctx.providers as any).voice = {
    isConfigured: () => true,
    tts: async (text: string) => Buffer.from(`ID3 fake audio ${text.length}`),
    music: async () => Buffer.from('ID3 fake music'),
    transcribe: async (_a: Buffer, _n: string, lang?: string) => {
      const take = listMedia(ctx.db, (ctx as any).pid, 'voiceover').sort((a, b) => b.version - a.version)[0]!;
      const words = take.prompt.replace(/\[[^\]]*\]/g, ' ').split(/\s+/).map(bare).filter(Boolean);
      voiceState.words = words.length;
      return { languageCode: lang ?? '', text: words.join(' '), words: words.map((w, i) => ({ text: w, start: 0.3 + i * 0.45, end: 0.65 + i * 0.45, type: 'word', speaker: 's0' })) };
    },
  };
}

const RJ = (o: unknown) => `סיום.\nRESULT_JSON: ${JSON.stringify(o)}`;

/** העובדים במחשב, מדומים: אותן פונקציות שהעובדים קוראים להן דרך ה-API */
async function world(ctx: T, pid: string, log: string[]) {
  beat(ctx, 'hf', 'sim');
  for (let guard = 0; guard < 10; guard++) {
    const t = nextTask(ctx, 'sim-agent') as any;
    if (!t) break;
    log.push(`agent:${t.kind}/${t.stage}`);
    const sb = currentStoryboard(ctx.db, pid);
    const shots = sb ? listShots(ctx.db, sb.id) : [];
    if (t.kind === 'flight') reportTask(ctx, t.id, { status: 'done', result: RJ({ checks: [{ id: 'chrome', ok: true, detail: '' }], blockedBy: [] }), worker: 'sim-agent' });
    else if (t.kind === 'look') reportTask(ctx, t.id, { status: 'done', result: RJ({ characters: [], produced: [] }), worker: 'sim-agent' });
    else if (t.kind === 'hf_unlimited') {
      const kind = t.stage === 'images' ? 'frame' : 'clip';
      const { latest } = latestMedia(ctx, pid);
      const produced: unknown[] = [];
      const ids: string[] = Array.isArray(t.shotIds) && t.shotIds.length ? t.shotIds : shots.map((s) => s.id);
      for (const id of ids) {
        const m = latest.get(`${kind}:${id}`);
        if (m && (m.status === 'ready' || m.status === 'approved')) continue;
        const s = sampleMedia();
        const nm = addExternalMedia(ctx, pid, { kind, shotId: id, data: kind === 'frame' ? s.png : (s.mp4 ?? Buffer.from('fake mp4')), mime: kind === 'frame' ? 'image/png' : 'video/mp4', filename: kind === 'frame' ? 'f.png' : 'c.mp4', source: 'higgsfield-unlimited' }, 'Claude');
        produced.push({ shotId: id, mediaId: nm.id });
        if (t.scope === 'pilot') break;
      }
      reportTask(ctx, t.id, { status: 'done', result: RJ({ produced, expected: produced.length, blockedBy: [] }), worker: 'sim-agent' });
    } else if (t.kind === 'qa') {
      const kind = t.stage === 'images' ? 'frame' : 'clip';
      const { latest } = latestMedia(ctx, pid);
      for (const s of shots) {
        const m = latest.get(`${kind}:${s.id}`);
        if (m && m.status === 'ready') setMediaQa(ctx, m.id, { verdict: 'pass', note: 'sim qa pass', rules: ['sim'] });
      }
      reportTask(ctx, t.id, { status: 'done', result: RJ({ produced: [], blockedBy: [] }), worker: 'sim-agent' });
    } else if (t.kind === 'final_qa') {
      let rules: string[] = [];
      try {
        rules = dnaChecks(ctx, pid, ['script', 'voice', 'audio', 'edit', 'delivery']).map((c) => c.id);
      } catch {
        rules = [];
      }
      reportTask(ctx, t.id, { status: 'done', result: RJ({ passed: true, score: 92, issues: [], rulesChecked: rules, summary: 'sim final ok' }), worker: 'sim-agent' });
    } else reportTask(ctx, t.id, { status: 'done', result: RJ({ blockedBy: [] }), worker: 'sim-agent' });
  }
  const e = nextEdit(ctx, 'sim-edit');
  if (e) {
    log.push(`edit:${e.run.id}`);
    const s = sampleMedia();
    const m = addExternalMedia(ctx, pid, { kind: 'final', data: s.mp4 ?? Buffer.from('fake'), mime: 'video/mp4', filename: 'final.mp4', source: 'edit-engine', sourceKey: `edit:${e.run.id}:sim`, extra: { editRun: e.run.id } }, 'מנוע העריכה');
    linkEditMedia(ctx, e.run.id, m.id);
    reportEdit(ctx, e.run.id, { status: 'done', report: { ok: true, issues: [] }, worker: 'sim-edit' });
  } else beat(ctx, 'edit', 'sim-edit');
}

interface SimOpts {
  /** מסד על קובץ, ו"הפעלה מחדש" (חיבור חדש לאותו קובץ) כל N סיבובים */
  restartEvery?: number;
  /** בעלים שלא עונה על שאלות עם מועד: הטייס ממשיך לבד עם ההמלצה */
  idleOnTimed?: boolean;
  /** תשובות שונות של ChatGPT (למשל שופט שמחזיר זבל) */
  gpt?: Record<string, unknown>;
  /** עוצרים בשאלה הראשונה בלי לענות */
  stopAtQuestion?: boolean;
  route?: 'unlimited' | 'credits';
}

function setup(trust: 1 | 2 | 3, o: SimOpts = {}) {
  const ctx = makeCtx();
  let file = '';
  if (o.restartEvery) {
    file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'apos-sim-')), 'sim.db');
    ctx.db.close();
    (ctx as { db: unknown }).db = openDb(file);
  }
  withVoice(ctx);
  (ctx.providers.text as Record<string, unknown>).openai = fakeGpt(o.gpt);
  // Claude שמצייר את הסטורי בורד (בלי רשת): פרומפטים מלאים, בלי פנים, ותנועת מצלמה שמתחלפת
  const draw = ctx.fake.generateStoryboard.bind(ctx.fake);
  ctx.fake.generateStoryboard = async (...a: Parameters<typeof draw>) => {
    const r = await draw(...a);
    return {
      ...r,
      data: r.data.map((sh, i) => ({
        ...sh,
        shotType: 'Medium shot',
        lens: '35mm',
        character: '',
        action: ACTIONS[i % ACTIONS.length],
        imagePrompt: `${ACTIONS[i % ACTIONS.length]}. Medium shot on a 35mm lens inside a bright modern barbershop, soft window light from the left, shelves with hair products in the background, natural colors.`,
        animationPrompt: `${MOVES[i % MOVES.length]}, one clear action, the scene ends calm.`,
        animationModel: 'Kling 3.0',
      })),
    };
  };
  const p = cmd.createProject(ctx, { name: 'Sim — clip', clientName: 'Client', settings: { generator: 'higgsfield', elevenVoiceId: 'voice-sim' } as never });
  (ctx as unknown as { pid: string }).pid = p.id;
  cmd.updateBrief(ctx, p.id, { ...BRIEFS.booking.brief, notes: '', durationSec: 25, voiceoverNeeded: true } as never);
  const policy = { trust, clientApproval: 'skip' as const, ...(o.route ? { route: o.route } : {}) };
  startRun(ctx, p.id, { by: 'owner', policy, ack: startAck(ctx, p.id, autopilotPolicySchema.parse(policy)) });
  return { ctx, pid: p.id, runId: lastRun(ctx, p.id)!.id, file };
}

async function simulate(trust: 1 | 2 | 3, o: SimOpts = {}) {
  const { ctx, pid, runId, file } = setup(trust, o);
  const asked: AutopilotQuestion[] = [];
  const log: string[] = [];
  let restarts = 0;
  for (let i = 0; i < 300; i++) {
    if (o.restartEvery && i > 0 && i % o.restartEvery === 0) {
      ctx.db.close();
      (ctx as { db: unknown }).db = openDb(file);
      restarts++;
    }
    autopilotTick(ctx);
    await drain(ctx);
    await world(ctx, pid, log);
    const r = getRun(ctx, runId)!;
    if (r.status === 'done' || r.status === 'stopped' || r.status === 'paused') break;
    if (r.question && !asked.some((q) => q.key === r.question!.key)) asked.push(r.question);
    if (r.question && o.stopAtQuestion) break;
    if (r.question && !(o.idleOnTimed && r.question.deadline)) {
      const q = r.question;
      const pick = q.options.find((x) => x.id === 'approve' || x.id === 'accept')?.id ?? q.recommended ?? q.options[0].id;
      answerQuestion(ctx, pid, { key: q.key, chosen: pick, by: 'owner', ownerConfirmed: true, note: '' });
    }
    ctx.advance(130);
  }
  return { ctx, pid, runId, asked, log, restarts };
}

type Sim = Awaited<ReturnType<typeof simulate>>;
const count = (ctx: Sim['ctx'], sql: string, ...args: string[]) => Number((ctx.db.prepare(sql).get(...args) as { n: number }).n);

/** מה שחייב להתקיים בסוף כל הפקה מדומה */
function expectCleanFinish(r: Sim) {
  const run = getRun(r.ctx, r.runId)!;
  expect(run.status, `${run.step}: ${run.reason}`).toBe('done');
  const errors = r.ctx.db.prepare("SELECT message FROM autopilot_log WHERE run_id = ? AND kind = 'error'").all(r.runId) as Array<{ message: string }>;
  expect(errors.map((e) => e.message)).toEqual([]);
  // הסרטון הסופי אושר בתשובה של הבעלים, לא לבד ולא אחרי זמן
  const final = listDecisions(r.ctx, r.runId).filter((d) => d.key.startsWith('final:'));
  expect(final.length).toBeGreaterThan(0);
  expect(final.at(-1)).toMatchObject({ chosen: 'approve', by: 'owner' });
  // בלי קרדיטים: אף הרצה בתשלום, אף רינדור או משימה שנשארו פתוחים
  expect(count(r.ctx, 'SELECT COUNT(*) AS n FROM hf_runs WHERE project_id = ?', r.pid)).toBe(0);
  const w = runWork(r.ctx, r.runId);
  expect([...w.agent, ...w.hf, ...w.edit]).toEqual([]);
  // שום דבר לא נשלח ללקוח ולא סומן כנמסר
  expect(getProject(r.ctx.db, r.pid)!.deliveredAt ?? null).toBeNull();
  // כל משימה לסוכן נוצרה מפעולה אחת בלבד (אין שליחה כפולה)
  const tasks = r.ctx.db.prepare('SELECT id FROM agent_tasks WHERE autopilot_run = ?').all(r.runId) as Array<{ id: string }>;
  const linked = actionRows(r.ctx, r.runId).map((a) => a.data.taskId).filter(Boolean);
  expect(new Set(linked).size).toBe(linked.length);
  expect(tasks.map((t) => t.id).sort()).toEqual([...linked].sort());
  // וכל משימת תור של הטייס — מפתח אחד
  const keyed = r.ctx.db.prepare('SELECT idempotency_key AS k FROM jobs WHERE idempotency_key LIKE ?').all(`autopilot:${r.runId}:%`) as Array<{ k: string }>;
  expect(new Set(keyed.map((x) => x.k)).size).toBe(keyed.length);
}
const stopsOf = (asked: AutopilotQuestion[]) => asked.map((q) => q.stop ?? q.type);

describe('autopilot: simulated full production (fake ChatGPT, ElevenLabs and workers)', () => {
  it('trust 1 stops at every creative gate: 6 owner questions', async () => {
    const r = await simulate(1);
    expectCleanFinish(r);
    expect(stopsOf(r.asked)).toEqual(['concept', 'script', 'voice', 'storyboard', 'images', 'final']);
  }, 120_000);

  it('trust 2 stops at script, images and final: 3 owner questions', async () => {
    const r = await simulate(2);
    expectCleanFinish(r);
    expect(stopsOf(r.asked)).toEqual(['script', 'images', 'final']);
  }, 120_000);

  it('trust 3 stops only at the final video: 1 owner question', async () => {
    const r = await simulate(3);
    expectCleanFinish(r);
    expect(stopsOf(r.asked)).toEqual(['final']);
  }, 120_000);

  it('an idle owner: timed gates continue with the recommendation; images continue only because the animation ahead is free; the final video still waits for him', async () => {
    const r = await simulate(2, { idleOnTimed: true });
    expectCleanFinish(r);
    const ds = listDecisions(r.ctx, r.runId);
    const script = ds.find((d) => d.key.startsWith('script:'))!;
    expect(script).toMatchObject({ by: 'timeout', chosen: 'approve' });
    const images = ds.filter((x) => x.key.startsWith('images:'));
    expect(images.length).toBeGreaterThan(0);
    for (const d of images) expect(d).toMatchObject({ by: 'timeout', chosen: 'approve' });
    const finals = ds.filter((x) => x.key.startsWith('final:'));
    expect(finals.length).toBeGreaterThan(0);
    for (const d of finals) expect(d.by).toBe('owner');
  }, 120_000);

  it('no double dispatch across restarts: a new connection to the same db every 4 ticks', async () => {
    const r = await simulate(2, { restartEvery: 4 });
    expect(r.restarts).toBeGreaterThan(5);
    expectCleanFinish(r);
    expect(stopsOf(r.asked)).toEqual(['script', 'images', 'final']);
  }, 120_000);
});

describe('autopilot acceptance', () => {
  it('malformed script judge output is unsure, never pass: asks without a recommendation even at trust 3', async () => {
    const r = await simulate(3, { gpt: { script_qa: { nonsense: true } }, stopAtQuestion: true });
    const q = r.asked[0];
    expect(q?.stop).toBe('script');
    expect(q.recommended).toBe('');
    expect(q.deadline).toBeNull();
    expect(actionRows(r.ctx, r.runId).some((a) => a.key.startsWith('script.approve:'))).toBe(false);
  }, 120_000);

  it('malformed storyboard judge output is unsure, never pass: re-checks once, then asks without a recommendation', async () => {
    const r = await simulate(3, { gpt: { storyboard_qa: 'not json at all' }, stopAtQuestion: true });
    const q = r.asked[0];
    expect(q?.step).toBe('storyboard');
    expect(q.recommended).toBe('');
    expect(q.deadline).toBeNull();
    const keys = actionRows(r.ctx, r.runId).map((a) => a.key);
    expect(keys.filter((k) => k.startsWith('storyboard.qa:'))).toHaveLength(2);
    expect(keys.some((k) => k.startsWith('storyboard.approve:'))).toBe(false);
  }, 120_000);

  it('a failed storyboard fix stays the pilot fix (budgeted rounds), not an "owner note" retried forever', async () => {
    // השופט פוסל שוט 2; Claude לא זמין לתיקון (אין json), אז כל תיקון שוט נכשל
    const sbFail = { score: 55, summary: 'shot 2 static', criteria: [], issues: [{ shot: 2, issue: 'המצלמה סטטית', severity: 'fail', fix: 'להוסיף תנועת מצלמה אחת ברורה' }] };
    const r = await simulate(3, { gpt: { storyboard_qa: sbFail }, stopAtQuestion: true });
    const keys = actionRows(r.ctx, r.runId).map((a) => a.key);
    expect(keys.filter((k) => k.startsWith('storyboard.fix:')).length).toBeGreaterThan(0);
    expect(keys.filter((k) => k.startsWith('storyboard.owner:'))).toEqual([]);
    const q = r.asked[0];
    expect(q?.step).toBe('storyboard');
    expect(q.type).toBe('gate');
    expect(q.deadline).toBeNull();
    expect(keys.some((k) => k.startsWith('storyboard.approve:'))).toBe(false);
  }, 120_000);

  it('cap 0 creates no credits run, even when asked directly in the pilot\'s name', async () => {
    const r = await simulate(3);
    expect(() => requestHfRun(autoCtx(r.ctx, r.runId), r.pid, 'animation', 'all', { group: 'faces', faces: true, custom: true })).toThrow(GateError);
    expect(() => requestHfRun(autoCtx(r.ctx, r.runId), r.pid, 'images', 'all')).toThrow(GateError);
    expect(count(r.ctx, 'SELECT COUNT(*) AS n FROM hf_runs WHERE project_id = ?', r.pid)).toBe(0);
  }, 120_000);

  it('the pilot cannot approve a stage with a failing QA; the owner still can', async () => {
    const r = await simulate(3);
    const sb = currentStoryboard(r.ctx.db, r.pid)!;
    const shot = listShots(r.ctx.db, sb.id)[0];
    const s = sampleMedia();
    const m = addExternalMedia(r.ctx, r.pid, { kind: 'frame', shotId: shot.id, data: s.png, mime: 'image/png', filename: 'f.png', source: 'higgsfield-unlimited' }, 'Claude');
    setMediaQa(r.ctx, m.id, { verdict: 'fail', note: 'יד עם שש אצבעות', rules: ['anatomy'] });
    expect(() => approveStage(autoCtx(r.ctx, r.runId), r.pid, 'images')).toThrow(/בדיקת איכות/);
    expect(() => approveStage(r.ctx, r.pid, 'images')).not.toThrow();
  }, 120_000);

  it('faces on the unlimited route: credits only for face shots and only inside a cap; cap 0 refuses', () => {
    const { ctx, pid, runId } = setup(3);
    const auto = autoCtx(ctx, runId);
    const item = [{ est: 20 }];
    expect(() => guardSpend(auto, pid, { items: item, what: 'faces', faces: true })).toThrow(GateError);
    updateRun(ctx, runId, { policy: { ...getRun(ctx, runId)!.policy, capCredits: 100 } });
    expect(() => guardSpend(auto, pid, { items: item, what: 'faces', faces: true })).not.toThrow();
    expect(() => guardSpend(auto, pid, { items: item, what: 'others' })).toThrow(GateError);
    expect(() => guardSpend(auto, pid, { items: [{ est: 200 }], what: 'faces', faces: true })).toThrow(GateError);
  });

  it('a duplicate action key is a no-op', () => {
    const { ctx, runId } = setup(2);
    const before = actionRows(ctx, runId).length;
    expect(addLog(ctx, runId, { step: 'script', kind: 'action', message: 'x', key: 'dup:1' })).toBeTruthy();
    expect(addLog(ctx, runId, { step: 'script', kind: 'action', message: 'x again', key: 'dup:1' })).toBeNull();
    expect(actionRows(ctx, runId).length).toBe(before + 1);
  });

  const seed = (ctx: Sim['ctx'], pid: string, runId: string) => {
    const at = ctx.now().toISOString();
    const hf = `hf-${at}`;
    const ed = `ed-${at}`;
    ctx.db.prepare("INSERT INTO hf_runs (id, project_id, stage, scope, status, requested_at, autopilot_run) VALUES (?, ?, 'images', 'all', 'queued', ?, ?)").run(hf, pid, at, runId);
    ctx.db.prepare("INSERT INTO edit_runs (id, project_id, status, edl, requested_at, autopilot_run) VALUES (?, ?, 'queued', '{}', ?, ?)").run(ed, pid, at, runId);
    // כמו actions.ts: משימה עם מפתח של ההרצה, ומשימה עקיפה (מפתח אחר) שהטייס הוסיף
    const direct = enqueueJob(ctx, { projectId: pid, type: 'concept.propose', idempotencyKey: `autopilot:${runId}:seed:${at}`, actor: AUTOPILOT_ACTOR }).job.id;
    const indirect = enqueueJob(ctx, { projectId: pid, type: 'music.generate', payload: { mediaId: 'none' }, idempotencyKey: `music.generate:seed:${at}`, actor: AUTOPILOT_ACTOR }).job.id;
    requestAgentTask(autoCtx(ctx, runId), pid, { kind: 'flight' });
    return { hf, ed, jobs: [direct, indirect] };
  };
  const nothingClaimable = async (ctx: Sim['ctx']) => {
    expect(await drain(ctx)).toBe(0);
    expect(nextTask(ctx, 'w')).toBeFalsy();
    expect(nextHfRun(ctx, 'w')).toBeNull();
    expect(nextEdit(ctx, 'w')).toBeNull();
  };

  it('after pause and after stop nothing of the run is claimable: jobs, agent tasks, credit runs, renders', async () => {
    const r = await simulate(2, { stopAtQuestion: true });
    const { ctx, pid, runId } = r;
    expect(getRun(ctx, runId)!.question?.stop).toBe('script');
    // משימות מכל סוג, של ההרצה הזאת
    const s1 = seed(ctx, pid, runId);
    expect(count(ctx, "SELECT COUNT(*) AS n FROM jobs WHERE id IN (?, ?) AND status = 'queued'", ...s1.jobs)).toBe(2);
    expect(runWork(ctx, runId).agent.length).toBeGreaterThan(0);
    pauseRun(ctx, pid, 'owner');
    await nothingClaimable(ctx);
    expect(count(ctx, "SELECT COUNT(*) AS n FROM jobs WHERE id IN (?, ?) AND status = 'cancelled'", ...s1.jobs)).toBe(2);

    resumeRun(ctx, pid, 'owner');
    ctx.advance(5);
    const s2 = seed(ctx, pid, runId);
    expect(count(ctx, "SELECT COUNT(*) AS n FROM jobs WHERE id IN (?, ?) AND status = 'queued'", ...s2.jobs)).toBe(2);
    stopRun(ctx, pid, 'owner');
    await nothingClaimable(ctx);
    expect(count(ctx, "SELECT COUNT(*) AS n FROM hf_runs WHERE id IN (?, ?) AND status = 'cancelled'", s1.hf, s2.hf)).toBe(2);
    expect(count(ctx, "SELECT COUNT(*) AS n FROM edit_runs WHERE id IN (?, ?) AND status = 'cancelled'", s1.ed, s2.ed)).toBe(2);
    expect(count(ctx, "SELECT COUNT(*) AS n FROM jobs WHERE id IN (?, ?) AND status = 'cancelled'", ...s2.jobs)).toBe(2);
  }, 120_000);

  it('migrations are idempotent from the previous schema version (27)', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'apos-mig-')), 'old.db');
    const old = new DatabaseSync(file);
    old.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)');
    for (let i = 0; i < 27; i++) {
      old.exec(MIGRATIONS[i]);
      old.prepare('INSERT INTO schema_version (version) VALUES (?)').run(i + 1);
    }
    old.prepare("INSERT INTO projects (id, name, client_name, created_at, updated_at) VALUES ('p-old', 'Old', 'Client', '2025-12-01T00:00:00Z', '2025-12-01T00:00:00Z')").run();
    old.close();
    for (let k = 0; k < 2; k++) {
      const db = openDb(file);
      expect((db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v).toBe(MIGRATIONS.length);
      expect((db.prepare('SELECT COUNT(*) AS n FROM schema_version').get() as { n: number }).n).toBe(MIGRATIONS.length);
      expect((db.prepare("SELECT name FROM projects WHERE id = 'p-old'").get() as { name: string }).name).toBe('Old');
      db.close();
    }
    expect(MIGRATIONS.length).toBeGreaterThan(27);
  });
});
