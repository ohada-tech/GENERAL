/**
 * מנוע הטייס: בכל סיבוב (כל 15 שניות מה-worker) עד 3 הרצות שהגיע זמנן מתקדמות צעד אחד.
 * צעד = תמונת מצב ← החלטה טהורה ← פעולה אחת לכל היותר, בטרנזקציה אחת עם רישום המפתח שלה ביומן.
 * תשובות לשאלות מריצות את ההשלכות שלהן באותה טרנזקציה שסוגרת את השאלה.
 */
import {
  ALWAYS_WAIT_STOPS,
  AUTOPILOT_STEP_LABELS,
  CREDIT_USD,
  MODEL_FAMILY_LABELS,
  PROTECTED_STOPS,
  TRUST_LABELS,
  autopilotPolicySchema,
  hfCostLabel,
  isCappedFamily,
  isLockedQuestion,
  isShotPick,
  policyLoosened,
  type AutopilotPolicy,
  type AutopilotQuestion,
  type AutopilotStep,
  type ModelFamily,
} from '@apos/shared';
import { stopAgreement } from '../autopilot-stops.js';
import { GateError, NotFoundError, autoCtx, type Ctx } from '../../context.js';
import { tx } from '../../db/db.js';
import { ALERT_BY, answerNote, execute, ownerOnlyEffects } from './actions.js';
import { deadlineAfter, isQuiet } from './clock.js';
import { decide, money } from './decide.js';
import * as d from './deps.js';
import { buildSnap } from './snapshot.js';
import {
  activeRun,
  addLog,
  autopilotEnabled,
  closeDecision,
  dueRuns,
  getRun,
  insertDecision,
  insertRun,
  lastRun,
  listDecisions,
  listLog,
  openDecision,
  setLogData,
  updateRun,
  type RunPatch,
} from './store.js';
import type { Action, AnswerInput, Budget, Decision, QuestionDraft, Run, RunState, Snap, StepTrace } from './types.js';

const MAX_RUNS_PER_TICK = 3;
/** הבעלים עבד בפרויקט בדקות האחרונות: הטייס לא דורס עבודה ידנית */
const OWNER_ACTIVE_SEC = 180;
const DUP_LIMIT = 5;
const ERROR_LIMIT = 3;
const BACKOFF_SEC = [60, 120, 300];
const WORKER_ALERT_SEC = 20 * 60;
/** בדיקה חוזרת של שאלה פתוחה (המצב יכול להשתנות גם בלי תשובה) */
const QUESTION_RECHECK_SEC = 300;
const ALERT_TITLE = `⏳ ${ALERT_BY} מחכה לך`;

const iso = (t: number) => new Date(t).toISOString();
const errText = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 400);

type OpenQuestion = AutopilotQuestion & { timed?: boolean; critical?: boolean };
type Actor = 'owner' | 'operator';

/* ---------- התראות ---------- */

function alert(ctx: Ctx, run: Run, text: string) {
  try {
    d.needsOwner(ctx, { projectId: run.projectId, text: text.slice(0, 480), by: ALERT_BY, link: `/projects/${run.projectId}/autopilot` });
  } catch (e) {
    console.warn('[autopilot] alert', errText(e));
  }
}
function resolveAlerts(ctx: Ctx, projectId: string, match?: string) {
  try {
    d.resolveAttention(ctx, { projectId, titlePrefix: ALERT_TITLE, ...(match ? { match } : {}) });
  } catch (e) {
    console.warn('[autopilot] resolve', errText(e));
  }
}
const questionText = (q: AutopilotQuestion) => `${q.title}${q.text ? `: ${q.text}` : ''}`;

/* ---------- שאלות ---------- */

/** סוגר את השאלה הפתוחה (המצב השתנה והיא כבר לא רלוונטית) */
function supersede(ctx: Ctx, run: Run): RunPatch {
  const open = openDecision(ctx, run.id);
  if (open) closeDecision(ctx, open.id, { chosen: 'superseded', by: '', agreed: null });
  if (!run.question && !open) return {};
  const { effects: _e, alertPending: _a, ...rest } = run.state;
  return { question: null, state: rest };
}

function openQuestion(ctx: Ctx, run: Run, q: QuestionDraft, effects: Record<string, Action[]>, waitFor: 'owner' | 'client', extra: Partial<RunState> = {}) {
  const now = ctx.now().getTime();
  const p = run.policy;
  if (run.question?.key === q.key) {
    // אותה שאלה עדיין פתוחה: רק בדיקה חוזרת. אם השתנה אם מותר להמשיך לבד (למשל ההמשך התחיל לעלות קרדיטים),
    // השאלה נכתבת מחדש: מועד חדש או בלי מועד, וההסבר של עכשיו — כדי שלא תוצג ספירה לאחור שלא תקרה
    const cur = run.question as OpenQuestion;
    let question: OpenQuestion | null = null;
    if (!!cur.timed !== !!q.timed) {
      const deadline = q.timed && q.recommended && p.answerTimeoutMin > 0 && !run.state.frozen ? iso(deadlineAfter(now, p.answerTimeoutMin, p.quietHours)) : null;
      question = { ...q, deadline };
    }
    const dlIso = (question ?? cur).deadline;
    const dl = dlIso ? Date.parse(dlIso) : Infinity;
    updateRun(ctx, run.id, {
      nextTickAt: iso(Math.min(dl > now ? dl : Infinity, now + QUESTION_RECHECK_SEC * 1000)),
      ...(question ? { question, reason: q.title } : {}),
      ...(Object.keys(extra).length ? { state: { ...run.state, ...extra } } : {}),
    });
    return;
  }
  const quiet = p.quietHours && isQuiet(now);
  const deadline = q.timed && q.recommended && p.answerTimeoutMin > 0 ? iso(deadlineAfter(now, p.answerTimeoutMin, p.quietHours)) : null;
  const question: OpenQuestion = { ...q, deadline };
  tx(ctx.db, () => {
    const cleared = supersede(ctx, run);
    const base = cleared.state ?? run.state;
    insertDecision(ctx, run, question, q.stop ?? q.step);
    addLog(ctx, run.id, { step: q.step, kind: 'owner', message: `שאלה: ${q.title}`, data: { key: q.key, type: q.type } });
    updateRun(ctx, run.id, {
      status: run.status === 'paused' ? 'paused' : 'waiting',
      step: q.step,
      waitingFor: waitFor,
      reason: q.title,
      question,
      state: { ...base, ...extra, effects, alertPending: quiet },
      waitingSince: iso(now),
      nextTickAt: iso(Math.min(deadline ? Date.parse(deadline) : Infinity, now + QUESTION_RECHECK_SEC * 1000)),
    });
  });
  // התראה אחת לכל שאלה; בשעות השקט היא יוצאת ב-08:00
  if (!quiet) alert(ctx, run, questionText(question));
}

/** שאלת תקלה של המנוע עצמו: פעולה שנכשלה שוב ושוב, או שההחלטה חוזרת על פעולה שכבר נעשתה */
function askStuck(ctx: Ctx, run: Run, step: AutopilotStep, key: string, what: string, detail: string, state: RunState, o: { rekey?: boolean } = {}) {
  const n = listDecisions(ctx, run.id).filter((x) => x.key.startsWith(`stuck:${key}:`)).length + 1;
  const q: QuestionDraft = {
    key: `stuck:${key}:${n}`,
    type: 'ops',
    step,
    stop: null,
    title: 'הטייס נתקע',
    text: `${what}: ${detail}`.slice(0, 500),
    options: [
      { id: 'retry', label: 'נסה שוב', primary: true },
      { id: 'pause', label: 'השהה את הטייס' },
    ],
    recommended: 'retry',
    why: 'זו תקלה טכנית, לא החלטה יצירתית',
    cost: null,
    allowNote: false,
    chips: [],
    items: [],
    link: `/projects/${run.projectId}/autopilot`,
    timed: false,
  };
  openQuestion(ctx, { ...run, state }, q, { retry: [{ do: 'error.clear', key, ...(o.rekey ? { rekey: true } : {}) }], pause: [{ do: 'run.pause', reason: 'השהית את הטייס' }] }, 'owner', state);
}

/* ---------- השער לפני הוצאה ---------- */

const SPEND_CODES = new Set(['cap', 'daily', 'job', 'owner_model', 'route', 'family']);
const ceilTo = (n: number, max: number) => Math.min(max, Math.ceil(n));

/**
 * guardSpend סירב (תקרה, יומי, ג'וב יקר, מודל של הבעלים, מסלול): זו החלטה על כסף, לא תקלה.
 * נפתחת שאלת תשלום עם הסכום שהשער חישב, בלי לספור ניסיון כושל ובלי "הטייס נתקע".
 */
function askSpend(ctx: Ctx, run: Run, dec: Extract<Decision, { type: 'do' }>, e: GateError, state: RunState) {
  const data = (e.data ?? {}) as Record<string, unknown>;
  const code = String(data.code);
  const est = Number(data.est) || 0;
  const spent = Number(data.spent) || 0;
  const prefix = `pay:spend:${code}:`;
  const n = listDecisions(ctx, run.id).filter((x) => x.key.startsWith(prefix)).length + 1;
  const pause: Action[] = [{ do: 'run.pause', reason: 'השהית את הטייס' }];
  const p = run.policy;
  let options: QuestionDraft['options'];
  let effects: Record<string, Action[]>;
  let title: string;
  if (code === 'cap') {
    const cap = Math.max(p.capCredits, ceilTo(((spent + est) * 11) / 10, 20_000));
    title = 'התקרה לא מספיקה';
    options = [{ id: 'pay', label: `לאשר עד ${money(cap)}`, primary: true }];
    effects = { pay: [{ do: 'policy.set', patch: { capCredits: cap } }] };
  } else if (code === 'daily') {
    const daily = Math.max(p.dailyCredits, ceilTo(((spent + est) * 11) / 10, 20_000));
    title = 'התקציב היומי לא מספיק';
    options = [{ id: 'pay', label: `להעלות את התקציב היומי ל-${money(daily)}`, primary: true }];
    effects = { pay: [{ do: 'policy.set', patch: { dailyCredits: daily } }] };
  } else if (code === 'job') {
    const job = Math.max(p.maxJobCredits, ceilTo(est, 2_000));
    title = 'שוט יקר במיוחד';
    options = [{ id: 'pay', label: `לאשר שוטים עד ${money(job)}`, primary: true }];
    effects = { pay: [{ do: 'policy.set', patch: { maxJobCredits: job } }] };
  } else if (code === 'family' && isCappedFamily(String(data.family) as ModelFamily)) {
    // תקרת משפחת מודלים (Seedance / Kling / תמונה) בהפקה הזאת: להעלות אותה, להחליף מודל (Seedance) או להשהות
    const fam = String(data.family) as keyof AutopilotPolicy['modelCaps'];
    const label = MODEL_FAMILY_LABELS[fam];
    const next = Math.max(p.modelCaps[fam], ceilTo(((spent + est) * 11) / 10, 20_000));
    title = `התקרה של ${label} לא מספיקה`;
    options = [
      { id: 'pay', label: `להעלות את התקרה של ${label} בהפקה הזאת ל-${money(next)}`, primary: true },
      ...(fam === 'seedance' ? [{ id: 'replace', label: 'להחליף את שוטי Seedance למודל ברירת המחדל' }] : []),
    ];
    effects = {
      pay: [{ do: 'policy.set', patch: { modelCaps: { ...p.modelCaps, [fam]: next } } }],
      ...(fam === 'seedance' ? { replace: [{ do: 'policy.set', patch: { ownerOnlyModels: 'replace' } } as Action] } : {}),
    };
  } else if (code === 'owner_model') {
    title = 'שוטים במודל שרק אתה מריץ';
    options = [
      { id: 'replace', label: 'להחליף למודל ברירת המחדל', primary: true },
      { id: 'allow', label: 'הרשה לטייס להריץ' },
    ];
    effects = { replace: [{ do: 'policy.set', patch: { ownerOnlyModels: 'replace' } }], allow: [{ do: 'policy.set', patch: { ownerOnlyModels: 'allow' } }] };
  } else {
    title = 'ההפקה לא במסלול קרדיטים';
    options = [{ id: 'credits', label: 'לעבור למסלול קרדיטים', primary: true }];
    effects = { credits: [{ do: 'policy.set', patch: { route: 'credits' } }] };
  }
  const q: QuestionDraft = {
    key: `${prefix}${n}`,
    type: 'payment',
    step: dec.step,
    stop: null,
    title,
    text: `${dec.message}: ${e.message}${est > 0 ? `
עלות משוערת: ${money(est)}.` : ''}`.slice(0, 600),
    options: [...options, { id: 'pause', label: 'השהה את הטייס' }],
    recommended: options[0].id,
    why: 'השער שלפני כל הוצאה עצר את ההרצה, ובלי אישור שלך לא מוציאים',
    cost: est > 0 ? { credits: Math.round(est * 100) / 100, usd: Math.round(est * CREDIT_USD * 100) / 100 } : null,
    allowNote: false,
    chips: [],
    items: [],
    link: `/projects/${run.projectId}/production`,
    timed: false,
  };
  openQuestion(ctx, { ...run, state }, q, { ...effects, pause }, 'owner', state);
}

/* ---------- תשובות ---------- */

export interface AnswerArgs {
  key: string;
  chosen: string;
  note?: string;
  chips?: string[];
  shots?: Array<{ shotId: string; note: string; pick?: string }>;
  by: Actor;
  ownerConfirmed?: boolean;
}

/** מפתח היומן של השלכה: תיקון שוטים נספר כסבב תיקון של השלב (decide סופר אותם לפי השוטים) */
function effectKey(e: Action, base: string, i: number) {
  if (e.do === 'answer.fix' && (e.target === 'images' || e.target === 'animation' || e.target === 'lipsync')) return `${e.target}.redo:ans:${base}:${i}`;
  if (e.do === 'answer.fix' && e.target === 'final') return `final.fix:ans:${base}:${i}`;
  // בחירה במעבר הריאליזם: נרשמת כסבב תיקון של התמונות (בלי shotIds, כך שלא נספרת בניסיונות של השוט)
  if (e.do === 'realism.apply') return `images.redo:ans:${base}:${i}`;
  return `ans:${base}:${i}`;
}

function applyAnswer(ctx0: Ctx, run: Run, a: AnswerInput & { chosen: string; by: Actor | 'timeout' }) {
  const ctx = autoCtx(ctx0, run.id);
  const q = run.question as OpenQuestion;
  const label = q.options.find((o) => o.id === a.chosen)?.label ?? a.chosen;
  const effects = run.state.effects?.[a.chosen] ?? [];
  const open = openDecision(ctx, run.id);
  const base = open?.id ?? q.key;
  const note = answerNote(a);
  tx(ctx.db, () => {
    if (open)
      closeDecision(ctx, open.id, {
        chosen: a.chosen,
        by: a.by,
        note: a.note,
        chips: a.chips,
        agreed: q.recommended ? a.chosen === q.recommended : null,
        critical: !!q.critical && !!q.recommended && a.chosen !== q.recommended,
      });
    addLog(ctx, run.id, {
      step: q.step,
      kind: 'owner',
      message: a.by === 'timeout' ? `אין תשובה בזמן: ממשיך עם ההמלצה (${label})` : `${a.by === 'operator' ? 'נענה בשמך' : 'בחרת'}: ${label}${note ? ` · ${note.slice(0, 200)}` : ''}`,
      data: { key: q.key, chosen: a.chosen, by: a.by },
    });
    effects.forEach((e, i) => {
      const k = effectKey(e, base, i);
      const logId = addLog(ctx, run.id, { step: q.step, kind: e.do === 'answer.fix' ? 'fix' : 'action', message: `לפי התשובה: ${label}`, key: k });
      if (!logId) return;
      const out = execute(ctx0, getRun(ctx, run.id)!, e, k, logId, { answer: { note: a.note, chips: a.chips, shots: a.shots, by: a.by, decisionKey: q.key } });
      if (out && Object.keys(out).length) setLogData(ctx, logId, out);
    });
    const cur = getRun(ctx, run.id)!;
    const { effects: _e, alertPending: _a, ...state } = cur.state;
    updateRun(ctx, run.id, {
      question: null,
      state,
      status: cur.status === 'paused' ? 'paused' : 'running',
      waitingFor: '',
      waitingSince: null,
      nextTickAt: null,
    });
  });
  resolveAlerts(ctx, run.projectId);
}

/** תשובה מהממשק (owner) או מסשן שמעביר את תשובת הבעלים (operator) */
export function answerQuestion(ctx: Ctx, projectId: string, input: AnswerArgs) {
  const run = activeRun(ctx, projectId);
  if (!run) throw new GateError('הטייס לא פועל בפרויקט הזה', 409);
  const q = run.question;
  if (!q || q.key !== input.key) throw new GateError('השאלה הזאת כבר לא פתוחה', 409);
  if (!q.options.some((o) => o.id === input.chosen)) throw new GateError('אפשרות לא מוכרת', 400);
  const locked = isLockedQuestion(q);
  // כסף, התחנות המוגנות, הפיילוט של הליפסינק, אישור לקוח, מודל שרק הבעלים מריץ: רק הבעלים מהממשק. לטוקן של המפעיל יש כל משימה של הסוכן,
  // ולכן "ownerConfirmed" שהוא שולח על עצמו לא מוכיח כלום
  if (input.by === 'operator' && (locked || ownerOnlyEffects(run.state.effects?.[input.chosen] ?? [])))
    throw new GateError('על ההחלטה הזאת עונה רק הבעלים, מהמסך של הטייס', 403, { code: 'owner_only' });
  if (locked && input.ownerConfirmed !== true) throw new GateError('בהחלטה הזאת צריך אישור מפורש של הבעלים', 403, { code: 'owner_confirm' });
  const shots = Array.isArray(input.shots)
    ? input.shots
        .filter((s) => s && typeof s.shotId === 'string')
        .map((s) => ({ shotId: s.shotId, note: String(s.note ?? '').slice(0, 1200), ...(isShotPick(s.pick) ? { pick: s.pick } : {}) }))
    : [];
  applyAnswer(ctx, run, {
    chosen: input.chosen,
    note: String(input.note ?? '').slice(0, 4000),
    chips: Array.isArray(input.chips) ? input.chips.map(String).slice(0, 12) : [],
    shots,
    by: input.by === 'operator' ? 'operator' : 'owner',
  });
  return runView(ctx, projectId);
}

/* ---------- סיבוב ---------- */

const traceChanged = (a: StepTrace[] | undefined, b: StepTrace[]) => JSON.stringify(a ?? []) !== JSON.stringify(b);

function doAction(ctx0: Ctx, run: Run, dec: Extract<Decision, { type: 'do' }>, snap: Snap, trace: StepTrace[]) {
  const ctx = autoCtx(ctx0, run.id);
  const now = ctx.now().getTime();
  // "נסה שוב" על פעולה שחזרה על מפתח קיים: אותה פעולה תחת מפתח חדש (המונים נשארים לפי המפתח של ההחלטה)
  const r = run.state.rekey?.[dec.key];
  const key = r ? `${dec.key}:r${r}` : dec.key;
  try {
    const result = tx(ctx.db, () => {
      const logId = addLog(ctx, run.id, { step: dec.step, kind: dec.kind ?? 'action', message: dec.message, key });
      if (!logId) return 'dup' as const;
      supersedeIn(ctx, run);
      const out = execute(ctx0, run, dec.action, key, logId, { snap });
      if (out && Object.keys(out).length) setLogData(ctx, logId, out);
      const cur = getRun(ctx, run.id)!;
      const errors = { ...(cur.state.errors ?? {}) };
      const dupes = { ...(cur.state.dupes ?? {}) };
      delete errors[dec.key];
      delete dupes[dec.key];
      const paused = cur.status === 'paused';
      updateRun(ctx, run.id, {
        status: paused ? 'paused' : 'running',
        step: dec.step,
        waitingFor: '',
        reason: paused ? cur.reason : dec.message,
        waitingSince: null,
        nextTickAt: null,
        state: { ...cur.state, errors, dupes, trace },
      });
      return 'ok' as const;
    });
    if (result === 'ok') return;
    // ההחלטה חוזרת על פעולה שכבר נעשתה: מחכים שהמצב יתעדכן; אחרי 5 פעמים — שאלה
    const cur = getRun(ctx, run.id)!;
    const dupes = { ...(cur.state.dupes ?? {}), [dec.key]: (cur.state.dupes?.[dec.key] ?? 0) + 1 };
    const state: RunState = { ...cur.state, dupes, trace };
    if (dupes[dec.key] >= DUP_LIMIT) return askStuck(ctx, cur, dec.step, dec.key, dec.message, 'הפעולה כבר בוצעה, והמצב לא התקדם', state, { rekey: true });
    updateRun(ctx, run.id, { state, nextTickAt: iso(now + 60_000) });
  } catch (e) {
    const msg = errText(e);
    const cur = getRun(ctx, run.id)!;
    if (e instanceof GateError && SPEND_CODES.has(String(e.data?.code))) {
      addLog(ctx, run.id, { step: dec.step, kind: 'info', message: `${dec.message}: ${msg}`, data: { key: dec.key, code: e.data?.code } });
      return askSpend(ctx, cur, dec, e, { ...cur.state, lastError: msg, trace });
    }
    const n = (cur.state.errors?.[dec.key] ?? 0) + 1;
    const state: RunState = { ...cur.state, errors: { ...(cur.state.errors ?? {}), [dec.key]: n }, lastError: msg, trace };
    const code = e instanceof GateError ? (e.data?.code ?? null) : null;
    addLog(ctx, run.id, { step: dec.step, kind: 'error', message: `${dec.message}: ${msg}`, data: { key: dec.key, attempt: n, code } });
    if (n >= ERROR_LIMIT) return askStuck(ctx, cur, dec.step, dec.key, dec.message, msg, state);
    updateRun(ctx, run.id, { state, reason: `תקלה (${n}/${ERROR_LIMIT}): ${msg}`, nextTickAt: iso(now + BACKOFF_SEC[n - 1] * 1000) });
  }
}

/** בתוך טרנזקציה: שאלה ישנה שכבר לא רלוונטית נסגרת לפני פעולה חדשה */
function supersedeIn(ctx: Ctx, run: Run) {
  const cleared = supersede(ctx, run);
  if (cleared.question !== undefined) updateRun(ctx, run.id, cleared);
}

function waitOn(ctx: Ctx, run: Run, dec: Extract<Decision, { type: 'wait' }>, snap: Snap, trace: StepTrace[]) {
  const now = ctx.now().getTime();
  const patch: RunPatch = { nextTickAt: iso(now + dec.retrySec * 1000) };
  let state: RunState = run.state;
  if (run.question || openDecision(ctx, run.id)) {
    const cleared = supersede(ctx, run);
    Object.assign(patch, cleared);
    if (cleared.state) state = cleared.state;
  }
  const changed = run.status !== 'waiting' || run.waitingFor !== dec.for || run.reason !== dec.reason || run.step !== dec.step;
  if (changed) {
    Object.assign(patch, { status: 'waiting', waitingFor: dec.for, reason: dec.reason, step: dec.step });
    if (run.status !== 'waiting' || run.waitingFor !== dec.for || !run.waitingSince) patch.waitingSince = iso(now);
    if (run.reason !== dec.reason) addLog(ctx, run.id, { step: dec.step, kind: 'wait', message: dec.reason });
  }
  // עובד במחשב כבוי יותר מ-20 דקות: התראה אחת; כשהוא חוזר — נסגרת
  const since = Date.parse(patch.waitingSince ?? run.waitingSince ?? iso(now));
  const quiet = run.policy.quietHours && isQuiet(now);
  const alerted = state.workerAlert as keyof Snap['workers'] | undefined;
  if (alerted && snap.workers[alerted]) {
    resolveAlerts(ctx, run.projectId, 'לא מחובר');
    const { workerAlert: _w, ...rest } = state;
    state = rest;
  } else if (dec.worker && !snap.workers[dec.worker] && !alerted && !quiet && now - since >= WORKER_ALERT_SEC * 1000) {
    alert(ctx, run, `המחשב לא מחובר (${dec.worker}): ${dec.reason}`);
    state = { ...state, workerAlert: dec.worker };
  }
  if (state !== run.state || traceChanged(run.state.trace, trace)) patch.state = { ...state, trace };
  updateRun(ctx, run.id, patch);
}

function finish(ctx: Ctx, run: Run, reason: string, trace?: StepTrace[]) {
  tx(ctx.db, () => {
    const cleared = supersede(ctx, run);
    const state = { ...(cleared.state ?? run.state), ...(trace ? { trace } : {}) };
    updateRun(ctx, run.id, { status: 'done', step: 'review', waitingFor: '', reason, question: null, state, finishedAt: iso(ctx.now().getTime()), nextTickAt: null });
    addLog(ctx, run.id, { step: 'review', kind: 'done', message: reason });
  });
  resolveAlerts(ctx, run.projectId);
}

/** השהיה (של הטייס או של הפרויקט): המועד של השאלה הפתוחה לא רץ בזמן ההשהיה */
function freeze(run: Run): RunPatch {
  if (!run.question?.deadline) return {};
  return { question: { ...run.question, deadline: null }, state: { ...run.state, frozen: true } };
}

/** חזרה מהשהיה: מועד מלא חדש מעכשיו (הבעלים לא ראה את השאלה בזמן ההשהיה), והתראה מחדש */
function thaw(ctx: Ctx, run: Run): Run {
  if (!run.state.frozen) return run;
  const { frozen: _f, ...state } = run.state;
  const now = ctx.now().getTime();
  const q = run.question as OpenQuestion | null;
  const p = run.policy;
  // רק שאלה שמותר להמשיך ממנה לבד מקבלת מועד; תשלום, תחנה מוגנת ותקלה נשארות בלי מועד
  const deadline = q && q.timed && q.recommended && p.answerTimeoutMin > 0 ? iso(deadlineAfter(now, p.answerTimeoutMin, p.quietHours)) : null;
  updateRun(ctx, run.id, { state, ...(q ? { question: { ...q, deadline } } : {}) });
  if (q && !(p.quietHours && isQuiet(now))) alert(ctx, run, questionText(q));
  return getRun(ctx, run.id)!;
}

function tickRun(ctx0: Ctx, run0: Run) {
  const ctx = autoCtx(ctx0, run0.id);
  let run = run0;
  const now = ctx.now().getTime();
  const project = d.getProject(ctx.db, run.projectId);
  if (!project) {
    updateRun(ctx, run.id, { status: 'stopped', reason: 'הפרויקט לא נמצא', finishedAt: iso(now), nextTickAt: null });
    return;
  }
  if (project.deliveredAt) return finish(ctx, run, 'הפרויקט סומן כנמסר');
  if (project.pipelineState !== 'active') {
    const reason = project.pipelineState === 'paused' ? 'הפרויקט מושהה. ממשיך כשתפעיל אותו' : 'הפרויקט עצור. ממשיך כשתפעיל אותו';
    if (run.reason !== reason || run.status !== 'waiting') addLog(ctx, run.id, { step: run.step, kind: 'wait', message: reason });
    const fz = freeze(run);
    updateRun(ctx, run.id, { status: 'waiting', waitingFor: 'owner', reason, nextTickAt: iso(now + 300_000), ...fz });
    return;
  }
  run = thaw(ctx, run);
  const last = d.lastOwnerActionAt(ctx, run.projectId);
  if (last && now - Date.parse(last) < OWNER_ACTIVE_SEC * 1000) {
    updateRun(ctx, run.id, { nextTickAt: iso(now + 60_000) });
    return;
  }
  const quiet = run.policy.quietHours && isQuiet(now);
  // שאלה שנשאלה בלילה: ההתראה יוצאת בבוקר
  if (run.state.alertPending && !quiet) {
    if (run.question) alert(ctx, run, questionText(run.question));
    updateRun(ctx, run.id, { state: { ...run.state, alertPending: false } });
    run = getRun(ctx, run.id)!;
  }
  const q = run.question as OpenQuestion | null;
  // תקלה של המנוע, או שער ההוצאה שעצר, מחכים לבעלים: לא מחליטים מחדש עד שעונים
  if (q?.key.startsWith('stuck:') || q?.key.startsWith('pay:spend:')) {
    updateRun(ctx, run.id, { nextTickAt: iso(now + QUESTION_RECHECK_SEC * 1000) });
    return;
  }
  const snap = buildSnap(ctx0, run);
  const { decision, trace } = decide(snap);
  // עבר הזמן: ממשיכים עם ההמלצה (רק לשאלה עם מועד; אף פעם לא בשעות השקט ולא בתשלום/תחנה מוגנת),
  // ורק אם ההחלטה על המצב של עכשיו היא עדיין אותה שאלה. אחרת (הלוח נערך, הכיוונים התחלפו) היא נסגרת כלא רלוונטית
  // תחנה מוגנת (תמונות, לוק) ממשיכה לבד רק כשההחלטה סימנה אותה כחינם (timed); הסרטון הסופי אף פעם לא
  const protectedQ =
    !!q &&
    (q.type === 'payment' || q.type === 'ops' || (q.stop !== null && ALWAYS_WAIT_STOPS.includes(q.stop)) || (q.stop !== null && PROTECTED_STOPS.includes(q.stop) && q.timed !== true));
  const expired = !!q?.deadline && !!q.recommended && !protectedQ && Date.parse(q.deadline) <= now && !quiet;
  // ההחלטה על המצב של עכשיו עדיין מסמנת את השאלה כמותרת להמשך לבד (למשל ההמשך עדיין לא עולה קרדיט)
  if (q && expired && decision.type === 'ask' && decision.question.key === q.key && decision.question.timed) {
    try {
      applyAnswer(ctx0, run, { chosen: q.recommended, note: '', chips: [], shots: [], by: 'timeout' });
    } catch (e) {
      const msg = errText(e);
      addLog(ctx, run.id, { step: q.step, kind: 'error', message: `ההמלצה לא בוצעה: ${msg}` });
      // ההמשך האוטומטי נכשל: השאלה נשארת לבעלים, בלי מועד
      updateRun(ctx, run.id, { question: { ...q, deadline: null }, nextTickAt: iso(now + QUESTION_RECHECK_SEC * 1000), state: { ...run.state, lastError: msg } });
    }
    return;
  }
  switch (decision.type) {
    case 'do':
      return doAction(ctx0, run, decision, snap, trace);
    case 'wait':
      return waitOn(ctx, run, decision, snap, trace);
    case 'ask':
      return openQuestion(ctx, run, decision.question, decision.effects, decision.waitFor ?? 'owner', traceChanged(run.state.trace, trace) ? { trace } : {});
    case 'done':
      return finish(ctx, run, decision.reason, trace);
    case 'stop':
      updateRun(ctx, run.id, { status: 'paused', step: decision.step, reason: decision.reason, nextTickAt: null, state: { ...run.state, trace } });
      addLog(ctx, run.id, { step: decision.step, kind: 'info', message: decision.reason });
      alert(ctx, run, decision.reason);
      return;
  }
}

/** סיבוב של הטייס: צעד אחד לכל הרצה פעילה שהגיע זמנה (עד 3) */
export function autopilotTick(ctx: Ctx): number {
  if (!autopilotEnabled(ctx)) return 0;
  let n = 0;
  for (const run of dueRuns(ctx, MAX_RUNS_PER_TICK)) {
    try {
      tickRun(ctx, run);
      n++;
      const cur = getRun(ctx, run.id);
      if (cur?.state.tickErrors) updateRun(ctx, run.id, { state: { ...cur.state, tickErrors: 0 } });
    } catch (e) {
      const msg = errText(e);
      console.error('[autopilot] tick', run.id, msg);
      try {
        // חריגה שחוזרת בכל סיבוב (תמונת המצב, ההחלטה): אחרי 3 ברצף — שאלה והתראה, לא שתיקה
        const cur = getRun(ctx, run.id) ?? run;
        const k = (cur.state.tickErrors ?? 0) + 1;
        const state: RunState = { ...cur.state, tickErrors: k, lastError: msg };
        addLog(ctx, run.id, { step: cur.step, kind: 'error', message: `תקלה בסיבוב: ${msg}`, data: { attempt: k } });
        if (k >= ERROR_LIMIT && !cur.question?.key.startsWith('stuck:')) askStuck(ctx, cur, cur.step, 'tick', 'תקלה בסיבוב של הטייס', msg, state);
        else updateRun(ctx, run.id, { nextTickAt: iso(ctx.now().getTime() + 120_000), state });
      } catch {
        /* המסד לא זמין: הסיבוב הבא ינסה שוב */
      }
    }
  }
  return n;
}

/* ---------- הפעלה, השהיה, עצירה ---------- */

export interface StartInput {
  policy?: unknown;
  ack?: unknown;
  by: Actor;
}

export const OPERATOR_LOCKED = ['capCredits', 'dailyCredits', 'maxJobCredits', 'modelCaps', 'ownerOnlyModels', 'trust', 'route', 'clientApproval', 'realismPass', 'lipsyncCredits'] as const;

export function startRun(ctx: Ctx, projectId: string, input: StartInput) {
  const p = d.getProject(ctx.db, projectId);
  if (!p) throw new NotFoundError('פרויקט');
  if (p.deliveredAt) throw new GateError('הפרויקט כבר נמסר', 409);
  if (activeRun(ctx, projectId)) throw new GateError('הטייס כבר פועל בפרויקט הזה', 409);
  const view = d.preflightView(ctx, projectId);
  if (!view.ready) {
    const blockers = [...view.plan.blockers, ...(view.requiredLeft ? [`${view.requiredLeft} שאלות חובה עוד פתוחות`] : [])];
    throw new GateError(`אי אפשר להתחיל: ${blockers.join(' · ') || 'השאלות המקדימות לא הושלמו'}`, 422, { code: 'blockers', blockers });
  }
  const patch = autopilotPolicySchema.partial().safeParse(input.policy ?? {});
  if (!patch.success) throw new GateError('מדיניות ההפקה לא תקינה', 400);
  const base = d.projectPolicy(ctx, projectId) as AutopilotPolicy;
  const policy: AutopilotPolicy = autopilotPolicySchema.parse({ ...base, ...patch.data });
  if (input.by === 'operator') {
    // סשן עם הטוקן מפעיל רק לפי מה שהבעלים קבע בשאלות המקדימות: לא כסף, לא רמת אמון, לא מסלול, לא מודל של הבעלים, לא ויתור על הלקוח
    // וגם כל הרחבה שהבעלים בלבד מאשר (policyLoosened), כדי ששדה חדש של הבעלים לא ייפתח לסשן בטעות
    const changed = [
      ...new Set([...OPERATOR_LOCKED.filter((k) => k in patch.data && JSON.stringify(patch.data[k]) !== JSON.stringify(base[k])), ...policyLoosened(base, policy)]),
    ];
    if (changed.length) throw new GateError(`את ההגדרות האלה קובע רק הבעלים: ${changed.join(', ')}`, 403, { code: 'owner_only', fields: changed });
    if (policy.trust === 3) throw new GateError('ברמה "עד הסוף" רק הבעלים מפעיל את הטייס', 403, { code: 'owner_only' });
    // התקרה לפי סוג נגזרת מהאפיון ומהשוטים, שסשן יכול לשנות: סשן מפעיל רק עד התקרה שהבעלים ראה בפעם האחרונה
    const seen = d.ownerCap(ctx, projectId) ?? 0;
    if (policy.capCredits > seen)
      throw new GateError(
        `התקרה של ההפקה (${hfCostLabel(policy.capCredits)}) גבוהה ממה שהבעלים אישר (${hfCostLabel(seen)}). רק הבעלים מפעיל עם התקרה הזאת`,
        403,
        { code: 'owner_only', fields: ['capCredits'] },
      );
  }
  const need = d.startAck(ctx, projectId, policy);
  const given = Array.isArray(input.ack) ? input.ack.map(String) : [];
  if (policy.trust === 3 && need.length && !need.every((x) => given.includes(x)))
    throw new GateError('ברמה "עד הסוף" צריך לאשר את הכללים שהטייס מוותר עליהם', 422, { code: 'ack', ack: need });
  tx(ctx.db, () => {
    d.setProjectSettings(ctx, projectId, {
      hfRoute: policy.route,
      audioProvider: 'elevenlabs',
      music: policy.music !== 'none',
      // תמיד היגספילד: על KIE יצירה מחדש משלמת ישר, מחוץ לתקרה ולשערים של הטייס
      generator: 'higgsfield' as const,
    });
    if (input.by !== 'operator') d.setOwnerCap(ctx, projectId, policy.capCredits);
    const r = insertRun(ctx, projectId, policy, { ack: policy.trust === 3 ? need : [] });
    addLog(ctx, r.id, { step: 'brief', kind: 'info', message: `הטייס הופעל: ${TRUST_LABELS[policy.trust].label}${input.by === 'operator' ? ' (מסשן בשמך)' : ''}` });
  });
  return runView(ctx, projectId);
}

/** עבודה של ההרצה שמתבטלת: queued תמיד, running רק בעצירה — שום דבר לא ממשיך לרוץ ולעלות כסף בשם הטייס */
function cancelWork(ctx: Ctx, runId: string, includeRunning: boolean) {
  const w = d.runWork(ctx, runId);
  const pick = (list: Array<{ id: string; status: string }>) => list.filter((x) => includeRunning || x.status === 'queued');
  let n = 0;
  for (const t of pick(w.agent)) {
    d.cancelTask(ctx, t.id);
    n++;
  }
  for (const r of pick(w.hf)) {
    d.cancelHfRun(ctx, r.id);
    n++;
  }
  for (const r of pick(w.edit)) {
    d.cancelEdit(ctx, r.id);
    n++;
  }
  const run = getRun(ctx, runId);
  if (run) n += d.cancelRunJobs(ctx, run, includeRunning);
  return n;
}

const mustActive = (ctx: Ctx, projectId: string) => {
  if (!d.getProject(ctx.db, projectId)) throw new NotFoundError('פרויקט');
  const run = activeRun(ctx, projectId);
  if (!run) throw new GateError('הטייס לא פועל בפרויקט הזה', 409);
  return run;
};
const viaSession = (by: Actor) => (by === 'operator' ? ' (מסשן בשמך)' : '');

export function pauseRun(ctx: Ctx, projectId: string, by: Actor = 'owner') {
  const run = mustActive(ctx, projectId);
  if (run.status !== 'paused')
    tx(ctx.db, () => {
      const n = cancelWork(ctx, run.id, false);
      updateRun(ctx, run.id, { status: 'paused', reason: 'הושהה', nextTickAt: null, ...freeze(getRun(ctx, run.id)!) });
      addLog(ctx, run.id, { step: run.step, kind: 'info', message: `הטייס הושהה${viaSession(by)}${n ? ` · בוטלו ${n} משימות שעוד לא התחילו` : ''}` });
    });
  return runView(ctx, projectId);
}

export function resumeRun(ctx: Ctx, projectId: string, by: Actor = 'owner') {
  const run = mustActive(ctx, projectId);
  if (run.status !== 'paused') throw new GateError('הטייס לא מושהה', 409);
  tx(ctx.db, () => {
    updateRun(ctx, run.id, { status: run.question ? 'waiting' : 'running', reason: run.question ? run.question.title : 'ממשיך', nextTickAt: null });
    addLog(ctx, run.id, { step: run.step, kind: 'info', message: `הטייס ממשיך${viaSession(by)}` });
  });
  // שאלה עם מועד שהוקפא: מועד מלא חדש מעכשיו, לא המלצה שרצה שניות אחרי החזרה
  thaw(ctx, getRun(ctx, run.id)!);
  return runView(ctx, projectId);
}

export function stopRun(ctx: Ctx, projectId: string, by: Actor = 'owner') {
  const run = mustActive(ctx, projectId);
  tx(ctx.db, () => {
    const n = cancelWork(ctx, run.id, true);
    const cleared = supersede(ctx, run);
    updateRun(ctx, run.id, {
      status: 'stopped',
      reason: 'נעצר',
      question: null,
      ...(cleared.state ? { state: cleared.state } : {}),
      finishedAt: iso(ctx.now().getTime()),
      nextTickAt: null,
      waitingFor: '',
    });
    addLog(ctx, run.id, { step: run.step, kind: 'info', message: `הטייס נעצר${viaSession(by)}${n ? ` · בוטלו ${n} משימות` : ''}` });
  });
  resolveAlerts(ctx, projectId);
  return runView(ctx, projectId);
}

/* ---------- תצוגה ---------- */

export function runView(ctx: Ctx, projectId: string) {
  if (!d.getProject(ctx.db, projectId)) throw new NotFoundError('פרויקט');
  const run = activeRun(ctx, projectId) ?? lastRun(ctx, projectId);
  const enabled = autopilotEnabled(ctx);
  const workers = d.workerBeats(ctx);
  const stops = stopAgreement(ctx);
  if (!run) return { enabled, run: null, steps: [], question: null, log: [], decisions: [], budget: null, plan: null, workers, stops };
  let budget: Budget | null = null;
  let trace = run.state.trace ?? [];
  if (run.status === 'running' || run.status === 'waiting' || run.status === 'paused') {
    try {
      const snap = buildSnap(ctx, run);
      budget = snap.budget;
      if (!trace.length) trace = decide(snap).trace;
    } catch {
      budget = null;
    }
  }
  let plan = null;
  try {
    plan = d.buildPlan(ctx, projectId, run.policy);
  } catch {
    plan = null;
  }
  const { effects, ...state } = run.state;
  return {
    enabled,
    run: { ...run, state: { ...state, options: effects ? Object.keys(effects) : [] } },
    steps: trace.map((t) => ({ ...t, label: AUTOPILOT_STEP_LABELS[t.key] })),
    question: run.question,
    log: listLog(ctx, run.id, 100),
    decisions: listDecisions(ctx, run.id),
    budget,
    plan,
    workers,
    stops,
  };
}
