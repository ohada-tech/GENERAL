/**
 * מנוע ההחלטות של הטייס: מתמונת מצב אחת — הצעד הבא. פונקציות טהורות, בלי מסד ובלי רשת.
 *
 * כללי הברזל:
 * - "עובר" רק כשיש בדיקה שעברה על אותו תוכן. חסר / לא ודאי / לא נקרא = מחכים או שואלים, אף פעם לא ממשיכים.
 * - לכל פעולה מפתח חד-פעמי בהרצה; הניסיונות נספרים מהיומן, כך שהפעלה מחדש של השרת לא מריצה שום דבר פעמיים.
 * - הוצאה רק בתוך התקרה שהבעלים כתב. מעבר לה, ג'וב יקר או מודל שרק הבעלים מריץ = שאלה בלי המשך אוטומטי.
 * - הסרטון הסופי לא מאושר לבד אף פעם. התמונות לפני הנפשה (והלוק) ממשיכים לבד אחרי שעה בלי תשובה רק כשההמשך לא עולה קרדיט.
 * - קריינות שלא אושרה ממשיכה לעריכה (שום דבר לא נשלח ולא יוצא קרדיט); הבעלים מאשר אותה עם הסרטון הסופי.
 */
import {
  ALWAYS_WAIT_STOPS,
  AUTOPILOT_STEPS,
  AUTOPILOT_STEP_LABELS,
  CREDIT_USD,
  FREE_TIMEOUT_STOPS,
  PROTECTED_STOPS,
  REASON_CHIPS,
  isCodeMotionShot,
  isGenerativeShot,
  isOwnerOnlyModel,
  policyStops,
  type AutopilotDecision,
  type AutopilotStep,
  type AutopilotStop,
  type Job,
  type JobType,
  type ProjectSettings,
  type QualityIssue,
  type ShotPick,
} from '@apos/shared';
import type { WorkerName } from '../worker-beats.js';
import type { Action, Decision, LipsyncItem, MediaStage, QuestionDraft, Snap, StageItem, StepTrace, TaskLite } from './types.js';

/* ---------- עזרים ---------- */

type StepOut = { status: 'done' | 'skipped' | 'active'; detail: string } | Decision;

const done = (detail = ''): StepOut => ({ status: 'done', detail });
const skipped = (detail = ''): StepOut => ({ status: 'skipped', detail });
const isDecision = (v: StepOut): v is Decision => 'type' in v;

const go = (step: AutopilotStep, key: string, message: string, action: Action, kind: 'action' | 'fix' | 'qa' = 'action'): Decision => ({ type: 'do', step, key, message, action, kind });

const RETRY: Record<'owner' | 'client' | 'job' | 'worker', number> = { owner: 300, client: 600, job: 25, worker: 50 };
const wait = (step: AutopilotStep, who: 'owner' | 'client' | 'job' | 'worker', reason: string, extra: { retrySec?: number; worker?: WorkerName } = {}): Decision => ({
  type: 'wait',
  step,
  for: who,
  reason,
  retrySec: extra.retrySec ?? RETRY[who],
  ...(extra.worker ? { worker: extra.worker } : {}),
});

export const tries = (s: Snap, prefix: string) => s.actions.filter((a) => a.key.startsWith(prefix)).length;
export const lastAction = (s: Snap, prefix: string) => s.actions.filter((a) => a.key.startsWith(prefix)).at(-1) ?? null;

/** תשובות אמיתיות (לא שאלה שהתבטלה מעצמה) */
export const answers = (s: Snap, prefix: string): AutopilotDecision[] => s.decisions.filter((d) => d.answeredAt && d.chosen && d.chosen !== 'superseded' && d.key.startsWith(prefix));
const chose = (s: Snap, prefix: string, option: string) => answers(s, prefix).some((d) => d.chosen === option);
const granted = (s: Snap, prefix: string, option = 'retry') => answers(s, prefix).filter((d) => d.chosen === option).length;

const activeJob = (s: Snap, ...types: JobType[]): Job | undefined => s.jobs.find((j) => types.includes(j.type) && (j.status === 'queued' || j.status === 'running'));
const lastFailed = (s: Snap, type: JobType): Job | undefined => {
  const j = s.jobs.find((x) => x.type === type);
  return j && j.status === 'failed' ? j : undefined;
};

/** משימת כתיבה שרצה: אומר גם כשאין מי שיכתוב (הגשר כבוי) */
function waitJob(step: AutopilotStep, j: Job, what: string): Decision {
  const err = j.status === 'queued' && j.lastError ? ` (${j.lastError.slice(0, 120)})` : '';
  // הגשר כבוי (bridgeOffline: "ממתין ל-..."): מחכים לעובד שכותב, כדי שתצא התראה אחרי 20 דקות ולא שתיקה של יממה
  const offline = j.status === 'queued' && (j.lastError ?? '').startsWith('ממתין ל-');
  return wait(step, 'job', `${what}${err}`, offline ? { worker: (j.lastError ?? '').includes('Claude Code') ? 'claude' : 'gpt' } : {});
}

/** המודל שמחליף מודל שרק הבעלים מריץ (או חומר ידני): מודל ההנפשה של הפרויקט אם הוא נוצר במודל, אחרת Kling 3.0 */
export function replacementVideoModel(settings: Partial<ProjectSettings> | undefined): string {
  const m = settings?.defaultAnimationModel ?? '';
  return m && !isOwnerOnlyModel(m) && !isCodeMotionShot({ animationModel: m }) && isGenerativeShot({ animationModel: m }, 'clip') ? m : 'Kling 3.0';
}

const usd = (credits: number) => Math.round(credits * CREDIT_USD * 100) / 100;
export const money = (credits: number) => `${Math.round(credits * 10) / 10} קרדיטים (כ-$${usd(credits)})`;
const costOf = (credits: number) => (credits > 0 ? { credits: Math.round(credits * 100) / 100, usd: usd(credits) } : null);

/** טביעת אצבע קצרה (FNV-1a) למפתחות */
export function keyHash(...parts: Array<string | number | null | undefined>): string {
  let h = 0x811c9dc5;
  for (const c of parts.map((p) => String(p ?? '')).join('|')) {
    h ^= c.codePointAt(0)!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

const nums = (items: Array<{ number: number }>) => items.map((i) => i.number).sort((a, b) => a - b).join(', ');
const shots = (n: number) => (n === 1 ? 'שוט אחד' : `${n} שוטים`);

/** free = ההמשך מהתחנה הזאת לא מוציא קרדיט: תחנה מוגנת (תמונות, לוק) מותרת להמשך לבד אחרי הזמן */
type AskInput = Partial<QuestionDraft> & Pick<QuestionDraft, 'key' | 'type' | 'title' | 'text' | 'options'> & { free?: boolean };
function ask(s: Snap, step: AutopilotStep, q: AskInput, effects: Record<string, Action[]>, waitFor: 'owner' | 'client' = 'owner'): Decision {
  const stop = (q.stop ?? null) as AutopilotStop | null;
  const guarded = stop !== null && (ALWAYS_WAIT_STOPS.includes(stop) || (PROTECTED_STOPS.includes(stop) && !(q.free && FREE_TIMEOUT_STOPS.includes(stop))));
  const locked = guarded || q.type === 'payment' || q.type === 'ops' || waitFor === 'client';
  // "לתקן" שנוגע לשוטים: השוטים עוברים עם השאלה, כדי שאפשר יהיה לכתוב הערה לכל שוט
  const fix = Object.values(effects)
    .flat()
    .find((a): a is Extract<Action, { do: 'answer.fix' }> => a.do === 'answer.fix');
  return {
    type: 'ask',
    step,
    effects,
    waitFor,
    question: {
      key: q.key,
      type: q.type,
      step,
      stop,
      title: q.title,
      text: q.text,
      options: q.options,
      recommended: q.recommended ?? '',
      why: q.why ?? '',
      cost: q.cost ?? null,
      allowNote: q.allowNote ?? false,
      chips: q.chips ?? [],
      items: q.items ?? [],
      link: q.link ?? `/projects/${s.project.id}`,
      timed: !locked && (q.timed ?? true) && !!q.recommended,
      critical: q.critical,
      ...(q.shots?.length ? { shots: q.shots } : fix?.shots.length ? { shots: fix.shots.map(({ shotId, number }) => ({ shotId, number })) } : {}),
      ...(q.shotPicks?.length ? { shotPicks: q.shotPicks } : {}),
    },
  };
}

const PAUSE: Action[] = [{ do: 'run.pause', reason: 'השהית את הטייס' }];
const page = (s: Snap, tab: string) => `/projects/${s.project.id}/${tab}`;

/** התחנות בפועל: רמת האמון, בלי מה שהבעלים הוריד מברירת המחדל של הסטודיו */
const stopsOf = (s: Snap) => policyStops(s.policy, s.stopsOff ?? []);
/** הבעלים הוריד את התחנה מברירת המחדל של הסטודיו: גם העצירה הנוספת של רמה 2 (רעיון מתחת לרף, דמות חדשה) לא חלה */
const stopOff = (s: Snap, stop: AutopilotStop) => (s.stopsOff ?? []).includes(stop);

/**
 * מה שבא אחרי תחנת התמונות או הלוק לא מוציא קרדיט: אנלימיטד, ההנפשה לא תצא בקרדיטים (פנים ב-1080p),
 * ואין הרצה בקרדיטים בתור. רק אז מותר להמשיך לבד מתחנה מוגנת אחרי שעה בלי תשובה.
 */
export function freeAhead(s: Snap): boolean {
  if (s.policy.route === 'credits') return false;
  if (s.hf.some((r) => r.active)) return false;
  return animationCost(s) <= 0;
}

/** תקלה שצריך בשבילה את הבעלים. "נסה שוב" מוסיף ניסיונות; "השהה" עוצר את ההרצה */
function ops(
  s: Snap,
  step: AutopilotStep,
  topic: string,
  title: string,
  text: string,
  extra: { options?: Array<{ id: string; label: string; danger?: boolean }>; effects?: Record<string, Action[]>; link?: string; retryLabel?: string; note?: boolean } = {},
): Decision {
  const n = answers(s, `ops:${topic}:`).length + 1;
  return ask(
    s,
    step,
    {
      key: `ops:${topic}:${n}`,
      type: 'ops',
      title,
      text,
      options: [{ id: 'retry', label: extra.retryLabel ?? 'נסה שוב', primary: true }, ...(extra.options ?? []), { id: 'pause', label: 'השהה את הטייס' }],
      recommended: 'retry',
      why: 'זו תקלה טכנית, לא החלטה יצירתית',
      allowNote: !!extra.note,
      timed: false,
      link: extra.link,
    },
    { retry: [], pause: PAUSE, ...(extra.effects ?? {}) },
  );
}

const has = (i: StageItem) => i.status === 'ready' || i.status === 'approved';
const ok = (i: StageItem) => i.status === 'approved' || (i.status === 'ready' && i.qa === 'pass');

/** ההערות של ממצאים כטקסט אחד לתיקון */
export const issuesText = (list: QualityIssue[]) =>
  list
    .map((i) => `${i.shotNumber ? `שוט ${i.shotNumber}: ` : ''}${i.issue}${i.fix ? ` ← ${i.fix}` : ''}`)
    .join('\n')
    .slice(0, 3500);

/* ---------- 1. אפיון ---------- */

function brief(s: Snap): StepOut {
  if (s.project.briefCompletedAt) return done('האפיון הושלם');
  if (!s.briefMissing.length) return go('brief', `brief.complete:${tries(s, 'brief.complete:') + 1}`, 'האפיון מלא: סוגר אותו ומתחיל', { do: 'brief.complete' });
  const prefix = `brief:missing:${keyHash(...s.briefMissing.map((m) => m.field))}:`;
  return ask(
    s,
    'brief',
    {
      key: `${prefix}${answers(s, prefix).length + 1}`,
      type: 'info',
      title: 'חסר מידע באפיון',
      text: `בלי זה אי אפשר לכתוב: ${s.briefMissing.map((m) => m.label).join(', ')}.`,
      options: [{ id: 'retry', label: 'מילאתי, תמשיך', primary: true }],
      recommended: 'retry',
      why: 'אלה שדות חובה של האפיון',
      timed: false,
      link: page(s, 'brief'),
    },
    { retry: [] },
  );
}

/* ---------- 2. רעיון ---------- */

function concept(s: Snap): StepOut {
  const c = s.concept;
  if (s.script.versions.length) return done('נקבע בתסריט');
  if (c.text.trim() && !c.options.length) return done('הרעיון שכתבת באפיון');
  const job = activeJob(s, 'concept.propose', 'script.generate');
  if (job) return waitJob('concept', job, 'מפתח כיוונים לרעיון');
  if (chose(s, 'ops:concept:', 'skip')) return skipped('התסריטאי יבחר רעיון');
  const proposed = tries(s, 'concept.propose:');
  if (!c.options.length) {
    if (proposed >= 2 + 2 * granted(s, 'ops:concept:'))
      return ops(s, 'concept', 'concept', 'פיתוח הרעיון נכשל', lastFailed(s, 'concept.propose')?.lastError?.slice(0, 200) || 'שני ניסיונות לא החזירו כיוונים.', {
        options: [{ id: 'skip', label: 'תמשיך לתסריט בלי שלב רעיון' }],
        effects: { skip: [] },
      });
    return go('concept', `concept.propose:a${proposed + 1}`, 'מפתח 3 כיוונים ובוחר את החזק', { do: 'concept.propose', avoid: [] });
  }
  // מתחת לרף: סבב נוסף שמתרחק ממה שנפסל, ורק אז שואלים
  if (c.belowBar && proposed < 2 && !answers(s, 'concept:').length)
    return go('concept', `concept.propose:a${proposed + 1}`, 'הרעיונות לא עברו את הרף: מפתח כיוונים אחרים', { do: 'concept.propose', avoid: c.options.map((o) => o.title).filter(Boolean).slice(0, 12) }, 'fix');
  const picked = c.options.find((o) => o.chosen) ?? null;
  const best = c.options.reduce((a, o) => (o.avg > a.avg ? o : a), c.options[0]);
  const gateNeeded = stopsOf(s).includes('concept') || (c.belowBar && s.policy.trust === 2 && !stopOff(s, 'concept'));
  const prefix = `concept:${keyHash(...c.options.map((o) => o.title))}:`;
  const gateAnswers = answers(s, prefix);
  // "אכתוב רעיון באפיון": מחכים לרעיון של הבעלים. כל עוד בשדה עדיין אחד הכיוונים (או כלום) — לא ממשיכים לתסריט
  if (gateAnswers.some((d) => d.chosen === 'mine') && !gateAnswers.some((d) => d.chosen.startsWith('pick'))) {
    if (c.text.trim() && !c.options.some((o) => o.chosen)) return done('הרעיון שכתבת באפיון');
    const p = 'concept:mine:';
    return ask(
      s,
      'concept',
      {
        key: `${p}${answers(s, p).length + 1}`,
        type: 'info',
        title: 'מחכה לרעיון שלך',
        text: 'כתוב את הרעיון בשדה הרעיון באפיון, ואני ממשיך ממנו לתסריט.',
        options: [{ id: 'retry', label: 'כתבתי, תמשיך', primary: true }],
        recommended: 'retry',
        why: 'בחרת לכתוב את הרעיון בעצמך',
        timed: false,
        link: page(s, 'brief'),
      },
      { retry: [] },
    );
  }
  if (gateNeeded && !gateAnswers.some((d) => d.chosen.startsWith('pick') || d.chosen === 'mine')) {
    const rec = c.options.indexOf(picked ?? best);
    return ask(
      s,
      'concept',
      {
        key: `${prefix}${answers(s, prefix).length + 1}`,
        type: 'gate',
        stop: 'concept',
        title: c.belowBar ? 'הרעיונות לא עברו את הרף' : 'איזה רעיון הולכים איתו?',
        text: c.options.map((o, i) => `${i + 1}. ${o.title} (${Math.round(o.avg * 10) / 10}): ${o.idea}`.slice(0, 260)).join('\n'),
        options: [
          ...c.options.slice(0, 4).map((o, i) => ({ id: `pick${i}`, label: o.title || `כיוון ${i + 1}`, primary: i === rec })),
          { id: 'again', label: 'תן כיוונים אחרים' },
          { id: 'mine', label: 'אכתוב רעיון באפיון' },
        ],
        recommended: `pick${rec}`,
        why: picked?.verdict || best.verdict || 'הציון הכי גבוה מול הקהל והמטרה',
        timed: !c.belowBar,
        link: page(s, 'brief'),
      },
      {
        ...Object.fromEntries(c.options.slice(0, 4).map((_, i) => [`pick${i}`, [{ do: 'concept.choose', index: i } as Action]])),
        again: [{ do: 'concept.propose', avoid: c.options.map((o) => o.title).filter(Boolean).slice(0, 12) }],
        mine: [],
      },
    );
  }
  return done(picked?.title || best.title || 'נבחר רעיון');
}

/* ---------- 3. תסריט ---------- */

function script(s: Snap): StepOut {
  const vs = s.script.versions;
  const latest = vs[0];
  const job = activeJob(s, 'script.generate', 'script.revise');
  if (job) return waitJob('script', job, job.type === 'script.revise' ? 'ChatGPT מתקן את התסריט' : 'ChatGPT כותב תסריט');
  if (!latest) {
    const n = tries(s, 'script.generate:');
    if (n >= 2 + 2 * granted(s, 'ops:script.generate:'))
      return ops(s, 'script', 'script.generate', 'כתיבת התסריט נכשלה', lastFailed(s, 'script.generate')?.lastError?.slice(0, 240) || 'לא חזר תסריט.', { link: page(s, 'script') });
    return go('script', `script.generate:a${n + 1}`, 'שולח את האפיון ל-ChatGPT לכתיבת תסריט', { do: 'script.generate' });
  }
  const link = page(s, 'script');
  const label = `v${latest.label}`;
  if (latest.status === 'client_approved') return done(`${label} אושר ע"י הלקוח`);
  if (latest.status === 'internal_approved') {
    if (s.policy.clientApproval === 'skip') return done(`${label} אושר פנימית`);
    // עותק זהה של גרסה שהלקוח כבר אישר (למשל "להישאר עם הגרסה המאושרת"): לא שואלים את הלקוח שוב על אותו טקסט
    const same = vs.find((v) => v.status === 'client_approved' && JSON.stringify(v.content) === JSON.stringify(latest.content));
    if (same) return done(`${label} זהה ל-v${same.label} שהלקוח אישר`);
    const prefix = `client:${latest.id}:`;
    return ask(
      s,
      'script',
      {
        key: `${prefix}${answers(s, prefix).length + 1}`,
        type: 'gate',
        stop: null,
        title: 'התסריט מחכה ללקוח',
        text: `תסריט ${label} אושר אצלך. שלח ללקוח וסמן כאן מה ענה${s.policy.approver ? ` (${s.policy.approver})` : ''}. ההפקה ממשיכה רק אחרי האישור.`,
        options: [
          { id: 'approved', label: 'הלקוח אישר', primary: true },
          { id: 'changes', label: 'הלקוח ביקש שינויים' },
          { id: 'skip', label: 'תמשיך בלי אישור לקוח' },
        ],
        recommended: 'approved',
        why: 'ברירת המחדל היא לחכות ללקוח לפני הפקה',
        allowNote: true,
        timed: false,
        link,
      },
      { approved: [{ do: 'script.client', versionId: latest.id }], changes: [{ do: 'script.changes', versionId: latest.id, from: 'client' }], skip: [{ do: 'policy.set', patch: { clientApproval: 'skip' } }] },
      'client',
    );
  }
  if (latest.status === 'changes_requested') {
    const prefix = `script.improve:${latest.id}:`;
    const n = tries(s, prefix);
    if (n >= 2 + granted(s, `ops:script.improve:${latest.id}:`))
      return ops(s, 'script', `script.improve:${latest.id}`, 'תיקון התסריט לא חזר', lastFailed(s, 'script.revise')?.lastError?.slice(0, 240) || `ChatGPT לא החזיר גרסה מתוקנת ל-${label}.`, { link });
    return go('script', `${prefix}a${n + 1}`, `מעביר את ההערות על ${label} ל-ChatGPT`, { do: 'script.improve', versionId: latest.id, note: s.script.changesNote(latest.id) }, 'fix');
  }

  // טיוטה
  const standing = vs.slice(1).find((v) => v.status === 'internal_approved' || v.status === 'client_approved');
  if (standing) {
    const prefix = `script:newer:${latest.id}:`;
    if (!chose(s, prefix, 'new')) {
      return ask(
        s,
        'script',
        {
          key: `${prefix}${answers(s, prefix).length + 1}`,
          type: 'choice',
          title: 'יש גרסה חדשה ליד התסריט המאושר',
          text: `${label} נוצרה אחרי ש-v${standing.label} אושר. עם מה ממשיכים?`,
          options: [
            { id: 'keep', label: `להישאר עם v${standing.label}`, primary: true },
            { id: 'new', label: `לעבור ל-${label}` },
          ],
          recommended: 'keep',
          why: 'מה שאושר נשאר בתוקף עד שמחליטים אחרת',
          link,
        },
        { keep: [{ do: 'script.choose', versionId: standing.id }], new: [] },
      );
    }
  }
  const c = s.script.check(latest.id);
  const manual = latest.source === 'manual' && c.verdict !== 'fail';
  const score = c.score === null ? '' : `${Math.round(c.score)}/100`;
  const gatePrefix = `script:${latest.id}:`;
  const scriptGate = (opts: { recommended: string; why: string; title: string; text: string; timed: boolean; other?: string }): Decision =>
    ask(
      s,
      'script',
      {
        key: `${gatePrefix}${answers(s, gatePrefix).length + 1}`,
        type: 'gate',
        stop: 'script',
        title: opts.title,
        text: opts.text,
        options: [
          { id: 'approve', label: 'מאושר', primary: opts.recommended === 'approve' },
          { id: 'changes', label: 'תקן לפי הערה', primary: opts.recommended === 'changes' },
          { id: 'rewrite', label: 'כתוב מחדש', primary: opts.recommended === 'rewrite' },
          ...(opts.other ? [{ id: 'other', label: 'קח את הגרסה הקודמת', primary: opts.recommended === 'other' }] : []),
        ],
        recommended: opts.recommended,
        why: opts.why,
        allowNote: true,
        chips: [...REASON_CHIPS],
        timed: opts.timed,
        link,
      },
      {
        approve: [{ do: 'script.approve', versionId: latest.id }],
        changes: [{ do: 'script.changes', versionId: latest.id, from: 'internal' }],
        rewrite: [{ do: 'script.rewrite', versionId: latest.id, note: s.script.failNotes(latest.id) }],
        ...(opts.other ? { other: [{ do: 'script.choose', versionId: opts.other } as Action] } : {}),
      },
    );

  if (c.verdict === 'pass' || manual) {
    if (stopsOf(s).includes('script'))
      return scriptGate({
        recommended: 'approve',
        why: manual ? 'גרסה שנשמרה ידנית' : `עבר את הבדיקה${score ? ` (${score}, רף ${c.threshold})` : ''}`,
        title: `תסריט ${label} מוכן`,
        text: `${latest.content.logline || latest.content.title}`.slice(0, 300),
        timed: true,
      });
    return go('script', `script.approve:${latest.id}`, `התסריט ${label} עבר את הבדיקה${score ? ` (${score})` : ''}: מאשר וממשיך`, { do: 'script.approve', versionId: latest.id, note: '' });
  }
  if (c.verdict === 'unsure')
    return scriptGate({
      recommended: '',
      why: 'הבדיקה האוטומטית לא הושלמה, אז אין לי על מה לסמוך',
      title: `תסריט ${label}: צריך את העיניים שלך`,
      text: `${latest.content.logline || latest.content.title}`.slice(0, 300),
      timed: false,
    });

  // לא עבר: סבבי כתיבה מחדש, ואז הגרסה הטובה ביותר
  const rewrites = tries(s, 'script.rewrite:');
  if (rewrites < s.policy.scriptRewrites)
    return go(
      'script',
      `script.rewrite:r${rewrites + 1}`,
      `תסריט ${label} לא עבר${score ? ` (${score}, רף ${c.threshold})` : ''}: מחזיר ל-ChatGPT עם הממצאים (סבב ${rewrites + 1})`,
      { do: 'script.rewrite', versionId: latest.id, note: s.script.failNotes(latest.id) },
      'fix',
    );
  const checked = vs
    .filter((v) => v.status === 'draft' && Date.parse(v.createdAt) >= Date.parse(s.run.startedAt))
    .map((v) => ({ v, c: s.script.check(v.id) }))
    .filter((x) => x.c.verdict !== 'unsure' && x.c.score !== null);
  const best = checked.reduce<(typeof checked)[number] | null>((a, x) => (!a || (x.c.score ?? 0) > (a.c.score ?? 0) ? x : a), null);
  const acceptable = !!best && s.policy.scriptAcceptQa > 0 && (best.c.score ?? 0) >= s.policy.scriptAcceptQa && !best.c.critical.length;
  if (acceptable && !stopsOf(s).includes('script'))
    return best!.v.id === latest.id
      ? go('script', `script.approve:${latest.id}`, `הגרסה הטובה ביותר אחרי ${rewrites} סבבים (${Math.round(best!.c.score ?? 0)}): בתוך מה שהרשית`, { do: 'script.approve', versionId: latest.id, note: '' })
      : go('script', `script.choose:${best!.v.id}`, `v${best!.v.label} היא הגרסה הטובה ביותר אחרי ${rewrites} סבבים: בוחר בה`, { do: 'script.choose', versionId: best!.v.id });
  const problems = [...c.critical, ...c.issues].slice(0, 4).join(' · ');
  const otherBest = best && best.v.id !== latest.id ? best.v : null;
  return scriptGate({
    recommended: acceptable && otherBest ? 'other' : 'changes',
    why: `אחרי ${rewrites} סבבי כתיבה עוד יש ממצאים, אז זו החלטה שלך${otherBest ? ` (v${otherBest.label} קיבלה ציון גבוה יותר)` : ''}`,
    title: `תסריט ${label} לא עבר את הרף${score ? ` (${score} מתוך ${c.threshold})` : ''}`,
    text: problems || `${latest.content.logline}`.slice(0, 300),
    timed: false,
    other: otherBest?.id,
  });
}

/* ---------- 4. קריינות ---------- */

function voice(s: Snap): StepOut {
  const v = s.voice;
  if (!v.needed) return skipped('סרטון בלי קריינות');
  if (!v.hasScript) return wait('voice', 'owner', 'אין עדיין תסריט מאושר לקריינות');
  const usable = v.takes.filter((t) => (t.status === 'ready' || t.status === 'approved') && (t.current || t.manual));
  const approved = usable.find((t) => t.approved);
  if (approved) return done(`טייק ${approved.version} מאושר`);
  const upload = usable.find((t) => t.manual);
  if (upload) return done('קריינות שהעלית');
  const job = activeJob(s, 'voiceover.generate', 'voice.qa');
  if (job) return waitJob('voice', job, job.type === 'voice.qa' ? 'מאזין לטייק ומשווה לתסריט' : 'מקליט קריינות ב-ElevenLabs');
  const link = page(s, 'voiceover');
  const byHand = chose(s, 'voice:', 'manual') || chose(s, 'ops:voice', 'manual');
  if (byHand) {
    const prefix = 'voice:upload:';
    return ask(
      s,
      'voice',
      { key: `${prefix}${answers(s, prefix).length + 1}`, type: 'info', title: 'מחכה לקריינות שלך', text: 'העלה את קובץ הקריינות לפרויקט, ואני ממשיך ממנו.', options: [{ id: 'retry', label: 'העליתי', primary: true }], recommended: 'retry', timed: false, link },
      { retry: [] },
    );
  }
  if (!v.configured)
    return ops(s, 'voice', 'voice.setup', 'ElevenLabs לא מחובר', 'בלי חיבור ל-ElevenLabs אין קריינות. חבר מפתח במסך המפתחות, או העלה קריינות בעצמך.', { options: [{ id: 'manual', label: 'אעלה קריינות בעצמי' }], effects: { manual: [] }, link });
  if (!v.hasVoice) {
    const prefix = 'voice:choose:';
    return ask(
      s,
      'voice',
      {
        key: `${prefix}${answers(s, prefix).length + 1}`,
        type: 'info',
        title: 'באיזה קול?',
        text: 'לא נבחר קול קריינות לפרויקט. בחר קול במסך הקריינות או בשאלות המקדימות.',
        options: [{ id: 'retry', label: 'בחרתי', primary: true }, { id: 'manual', label: 'אעלה קריינות בעצמי' }],
        recommended: 'retry',
        timed: false,
        link,
      },
      { retry: [], manual: [] },
    );
  }
  if (v.takes.some((t) => t.status === 'generating')) return wait('voice', 'job', 'מקליט קריינות ב-ElevenLabs');

  const cur = usable.filter((t) => t.current);
  const unjudged = cur.find((t) => !t.qa && tries(s, `voice.qa:${t.mediaId}:`) < 2);
  if (unjudged) {
    const n = tries(s, `voice.qa:${unjudged.mediaId}:`);
    return go('voice', `voice.qa:${unjudged.mediaId}:a${n + 1}`, `בודק את טייק ${unjudged.version}: הגייה, מילים חסרות ותזמון`, { do: 'voice.qa', mediaId: unjudged.mediaId }, 'qa');
  }
  const passed = cur.filter((t) => t.qa?.verdict === 'pass');
  const prefix = `voice:${v.textKey}:`;
  // "להמשיך": הטייק ממשיך לעריכה בלי אישור, ואתה מאשר אותו עם הסרטון הסופי. לכן התחנה תמיד עם מועד ולא חוסמת את העריכה
  const later = (take: (typeof cur)[number]) => answers(s, `${prefix}${take.mediaId}:`).some((d) => d.chosen === 'later');
  const gate = (take: (typeof cur)[number], why: string): Decision => {
    const pass = take.qa?.verdict === 'pass';
    return ask(
      s,
      'voice',
      {
        key: `${prefix}${take.mediaId}:${answers(s, `${prefix}${take.mediaId}:`).length + 1}`,
        type: 'gate',
        stop: 'voice',
        title: `קריינות מוכנה (טייק ${take.version})`,
        text: take.qa?.summary?.slice(0, 260) || 'תאזין ותחליט. בלי תשובה הטייק ממשיך לעריכה, ותאשר אותו עם הסרטון הסופי.',
        options: [
          { id: 'accept', label: 'מאושר', primary: pass },
          { id: 'later', label: 'להמשיך, אאשר עם הסרטון הסופי', primary: !pass },
          { id: 'another', label: 'טייק נוסף' },
          { id: 'manual', label: 'אפיק בעצמי' },
        ],
        recommended: pass ? 'accept' : 'later',
        why,
        allowNote: true,
        chips: ['הגייה', 'קצב', 'טון', 'לא מה שביקשתי'],
        timed: true,
        items: [{ label: `טייק ${take.version}`, link: `/api/media/${take.mediaId}/file` }],
        link,
      },
      { accept: [{ do: 'voice.pick', mediaId: take.mediaId }], later: [], another: [{ do: 'voice.generate', respell: take.qa?.respell ?? [] }], manual: [] },
    );
  };
  const voiceStop = stopsOf(s).includes('voice');
  if (passed.length) {
    const best = passed.find((t) => t.mediaId === s.voice.best?.mediaId) ?? passed[0];
    if (voiceStop && !later(best)) return gate(best, `עבר את הבדיקה (${Math.round(best.qa!.score)})`);
    if (s.policy.trust === 2 || later(best)) return done(`טייק ${best.version} עבר בדיקה, ממשיך לעריכה ותאשר אותו עם הסרטון`);
    return go('voice', `voice.pick:${best.mediaId}`, `טייק ${best.version} עבר בדיקה: נבחר לעריכה`, { do: 'voice.pick', mediaId: best.mediaId });
  }
  // לא ודאי (אין תמלול): לא מקליטים שוב בשביל זה. הטייק ממשיך לעריכה, והבעלים מאזין לו בסרטון הסופי
  const unsure = cur.filter((t) => !t.qa || t.qa.verdict === 'unsure');
  if (unsure.length && !cur.some((t) => t.qa?.verdict === 'fail')) {
    const t = unsure[0];
    if (voiceStop && !later(t)) return gate(t, 'הבדיקה האוטומטית לא הושלמה. בלי תשובה הטייק ממשיך לעריכה, ותאשר אותו עם הסרטון הסופי');
    return done(`טייק ${t.version} בלי בדיקה אוטומטית, ממשיך לעריכה ותאשר אותו עם הסרטון הסופי`);
  }
  // "טייק נוסף" בשער מקליט בעצמו (השלכה של התשובה) ונספר כטייק; בשאלת "אף טייק לא עבר" הוא רק מוסיף לתקציב
  const another = answers(s, prefix).filter((d) => d.chosen === 'another');
  const made = tries(s, `voice.generate:${v.textKey}:`) + another.filter((d) => !d.key.startsWith(`${prefix}stuck:`)).length;
  const budget = s.policy.voTakes + 2 * granted(s, 'ops:voice.make:') + another.length;
  if (made < budget && !(made >= s.policy.voTakes && !cur.length && !granted(s, 'ops:voice.make:'))) {
    const respell = new Map<string, string>();
    for (const t of cur) for (const r of t.qa?.respell ?? []) respell.set(r.word, r.say);
    return go('voice', `voice.generate:${v.textKey}:a${made + 1}`, made ? `טייק נוסף עם תיקוני הגייה (${made + 1} מתוך ${budget})` : 'מקליט קריינות מהתסריט', { do: 'voice.generate', respell: [...respell].map(([word, say]) => ({ word, say })) }, made ? 'fix' : 'action');
  }
  if (!cur.length)
    return ops(s, 'voice', 'voice.make', 'הקלטת הקריינות נכשלה', lastFailed(s, 'voiceover.generate')?.lastError?.slice(0, 240) || 'לא נוצר טייק שמתאים לתסריט.', { options: [{ id: 'manual', label: 'אעלה קריינות בעצמי' }], effects: { manual: [] }, link });
  const best = cur.reduce((a, t) => ((t.qa?.score ?? 0) > (a.qa?.score ?? 0) ? t : a), cur[0]);
  return ask(
    s,
    'voice',
    {
      key: `${prefix}stuck:${answers(s, `${prefix}stuck:`).length + 1}`,
      type: 'choice',
      title: 'אף טייק קריינות לא עבר',
      text: `${cur.length} טייקים נבדקו. הטוב מביניהם: טייק ${best.version}. ${best.qa?.summary ?? ''}`.slice(0, 320),
      options: [
        { id: 'another', label: 'עוד טייק', primary: true },
        { id: 'accept', label: `לקחת את טייק ${best.version}` },
        { id: 'manual', label: 'אפיק בעצמי' },
      ],
      recommended: 'another',
      why: 'אף טייק לא עבר, ולכן אני לא בוחר לבד',
      allowNote: true,
      chips: ['הגייה', 'קצב', 'טון'],
      timed: false,
      items: cur.slice(0, 5).map((t) => ({ label: `טייק ${t.version}`, link: `/api/media/${t.mediaId}/file` })),
      link,
    },
    { another: [], accept: [{ do: 'voice.pick', mediaId: best.mediaId }], manual: [] },
  );
}

/* ---------- 5. סטורי בורד ---------- */

function storyboard(s: Snap): StepOut {
  const b = s.storyboard;
  const link = page(s, 'storyboard');
  const job = activeJob(s, 'storyboard.generate');
  if (job) return waitJob('storyboard', job, 'Claude בונה סטורי בורד');
  const build = (why: string): Decision => {
    const prefix = `storyboard.generate:${b.scriptId}:`;
    const n = tries(s, prefix);
    if (n >= 2 + 2 * granted(s, 'ops:storyboard:'))
      return ops(s, 'storyboard', 'storyboard', 'בניית הסטורי בורד נכשלה', lastFailed(s, 'storyboard.generate')?.lastError?.slice(0, 240) || 'לא נוצר סטורי בורד.', { link });
    return go('storyboard', `${prefix}a${n + 1}`, why, { do: 'storyboard.generate', versionId: b.scriptId });
  };
  if (!b.board) return b.scriptId ? build('בונה סטורי בורד מהתסריט המאושר') : wait('storyboard', 'owner', 'אין תסריט מאושר לסטורי בורד');
  if (!b.matchesScript && b.scriptId) {
    const prefix = `storyboard:script:${b.board.id}:${b.scriptId}:`;
    if (!b.hasMedia) return build('התסריט השתנה: בונה סטורי בורד מהגרסה החדשה');
    if (!chose(s, prefix, 'keep')) {
      return ask(
        s,
        'storyboard',
        {
          key: `${prefix}${answers(s, prefix).length + 1}`,
          type: 'choice',
          title: 'התסריט השתנה אחרי הסטורי בורד',
          text: 'כבר יש תמונות לסטורי בורד הנוכחי. לבנות סטורי בורד חדש מהתסריט המעודכן, או להישאר עם הקיים?',
          options: [
            { id: 'keep', label: 'להישאר עם הקיים', primary: true },
            { id: 'rebuild', label: 'לבנות מחדש' },
          ],
          recommended: 'keep',
          why: 'בנייה מחדש מאבדת את התמונות שכבר נוצרו',
          timed: false,
          link,
        },
        { keep: [], rebuild: [{ do: 'storyboard.generate', versionId: b.scriptId }] },
      );
    }
  }
  if (b.board.status === 'approved') return done(`${shots(b.shots.length)}, מאושר`);
  if (b.fixing.length) return wait('storyboard', 'job', `Claude מתקן ${shots(b.fixing.length)}`);
  // הערות שהבעלים כתב על שוטים ועוד לא טופלו
  if (b.ownerNotes.length) {
    const prefix = `storyboard.owner:${keyHash(...b.ownerNotes.map((o) => `${o.shotId}:${o.note}`))}:`;
    const n = tries(s, prefix);
    if (n < 2 + granted(s, 'ops:storyboard.owner:'))
      return go('storyboard', `${prefix}a${n + 1}`, `מתקן ${shots(b.ownerNotes.length)} לפי ההערות שלך`, { do: 'storyboard.fix', items: b.ownerNotes.map(({ shotId, note }) => ({ shotId, note })), fromOwner: true }, 'fix');
    return ops(s, 'storyboard', 'storyboard.owner', 'תיקון שוטים לא הצליח', `ההערות על שוטים ${nums(b.ownerNotes)} לא טופלו אחרי שני ניסיונות.`, { link });
  }
  if (b.reopened) {
    // כל פתיחה לעריכה היא שאלה חדשה; null = אין פעולה של הבעלים ביומן (פתיחה מסשן, או יומן ישן) — נחשב פנוי ושואלים
    const prefix = `storyboard:reopened:${b.board.id}:${b.reopenKey ?? ''}:`;
    if (!chose(s, prefix, 'continue')) {
      const asked = !!s.run.question?.key.startsWith(prefix);
      if (!asked && s.ownerIdleSec !== null && s.ownerIdleSec < 600) return wait('storyboard', 'owner', 'פתחת את הסטורי בורד לעריכה. ממשיך כשתסיים', { retrySec: 120 });
      return ask(
        s,
        'storyboard',
        {
          key: `${prefix}${answers(s, prefix).length + 1}`,
          type: 'choice',
          title: 'סיימת לערוך את הסטורי בורד?',
          text: 'הסטורי בורד פתוח לעריכה. כשמסיימים, אני בודק אותו וממשיך.',
          options: [
            { id: 'continue', label: 'סיימתי, תמשיך', primary: true },
            { id: 'pause', label: 'השהה את הטייס' },
          ],
          recommended: 'continue',
          why: 'לא נגעו בו 10 דקות',
          link,
        },
        { continue: [], pause: PAUSE },
      );
    }
  }
  const qaPrefix = `storyboard.qa:${b.board.id}:${b.artifact}:`;
  const qaJob = activeJob(s, 'storyboard.qa');
  if (qaJob) return waitJob('storyboard', qaJob, 'בודק את הסטורי בורד מול ה-DNA');
  const qaRuns = tries(s, qaPrefix);
  const unsure = b.report?.verdict === 'unsure';
  if ((!b.report || unsure) && qaRuns < 2 + 2 * granted(s, 'ops:storyboard.qa:'))
    return go('storyboard', `${qaPrefix}a${qaRuns + 1}`, unsure ? 'הבדיקה לא הייתה חד משמעית: בודק שוב' : 'בודק את הסטורי בורד: קריינות, רצף, מצלמה ומודלים', { do: 'storyboard.qa' }, 'qa');
  if (!b.report)
    return ops(s, 'storyboard', 'storyboard.qa', 'בדיקת הסטורי בורד לא הושלמה', lastFailed(s, 'storyboard.qa')?.lastError?.slice(0, 240) || 'הבדיקה לא החזירה תוצאה.', {
      options: [{ id: 'approve', label: 'לאשר כמו שהוא' }],
      effects: { approve: [{ do: 'storyboard.approve' }] },
      link,
    });
  const gatePrefix = `storyboard:${b.board.id}:${b.artifact}:`;
  const gate = (o: { title: string; text: string; recommended: string; why: string; timed: boolean; more: boolean }): Decision =>
    ask(
      s,
      'storyboard',
      {
        key: `${gatePrefix}${answers(s, gatePrefix).length + 1}`,
        type: 'gate',
        stop: 'storyboard',
        title: o.title,
        text: o.text,
        options: [
          { id: 'approve', label: 'מאושר', primary: o.recommended === 'approve' },
          { id: 'changes', label: 'תקן לפי הערה', primary: o.recommended === 'changes' },
          ...(o.more ? [{ id: 'more', label: 'עוד סבב תיקונים', primary: o.recommended === 'more' }] : []),
        ],
        recommended: o.recommended,
        why: o.why,
        allowNote: true,
        chips: [...REASON_CHIPS],
        timed: o.timed,
        link,
      },
      {
        approve: [{ do: 'storyboard.approve' }],
        changes: [{ do: 'answer.fix', target: 'storyboard', shots: b.shots.map((x) => ({ shotId: x.id, number: x.number, mediaId: null })) }],
        ...(o.more ? { more: [] } : {}),
      },
    );
  if (b.report.verdict === 'pass') {
    if (stopsOf(s).includes('storyboard'))
      return gate({ title: 'הסטורי בורד מוכן', text: `${shots(b.shots.length)}. ${b.report.summary}`.slice(0, 300), recommended: 'approve', why: 'עבר את כל הבדיקות', timed: true, more: false });
    return go('storyboard', `storyboard.approve:${b.board.id}:${b.artifact}`, 'הסטורי בורד עבר את הבדיקה: מאשר וממשיך', { do: 'storyboard.approve' });
  }
  if (b.report.verdict === 'fail') {
    const fails = b.report.issues.filter((i) => i.severity === 'fail');
    const global = fails.filter((i) => !i.shotId);
    const regens = tries(s, 'storyboard.regen:');
    const rounds = tries(s, 'storyboard.fix:');
    const budget = s.policy.storyboardRounds + granted(s, 'storyboard:', 'more');
    if (global.length && !b.hasMedia && regens < 1)
      return go('storyboard', `storyboard.regen:${regens + 1}`, `ממצאים על הסרט כולו (${global.length}): בונה סטורי בורד מחדש לפיהם`, { do: 'storyboard.generate', versionId: b.scriptId, notes: issuesText(fails) }, 'fix');
    const all = new Map<string, string[]>();
    for (const i of fails) if (i.shotId) all.set(i.shotId, [...(all.get(i.shotId) ?? []), `${i.issue}${i.fix ? ` ← ${i.fix}` : ''}`]);
    // שוט שהתמונה שלו כבר אושרה: תיקון סטורי בורד יפסול אותה, ולכן הטייס לא שולח אותו לבד — שואל אותך (בלי המשך אוטומטי)
    const locked = new Set(b.approvedFrames);
    const held = [...all].filter(([id]) => locked.has(id));
    const byShot = new Map([...all].filter(([id]) => !locked.has(id)));
    if (held.length) {
      const prefix = `storyboard:approvedfix:${keyHash(...held.map(([id, n]) => `${id}:${n.join('|')}`))}:`;
      const kept = chose(s, prefix, 'keep');
      if (!kept && !chose(s, prefix, 'fix')) {
        const nOf = new Map(b.shots.map((x) => [x.id, x.number]));
        const heldList = held.map(([id, n]) => ({ shotId: id, number: nOf.get(id) ?? 0, note: n.join('\n').slice(0, 1200) }));
        return ask(
          s,
          'storyboard',
          {
            key: `${prefix}${answers(s, prefix).length + 1}`,
            type: 'choice',
            title: 'ממצא בסטורי בורד על שוט עם תמונה מאושרת',
            text: `${heldList.map((x) => `שוט ${x.number}: ${x.note.split('\n')[0]}`).join('\n')}`.slice(0, 500),
            options: [
              { id: 'keep', label: 'להשאיר את השוט והתמונה', primary: true },
              { id: 'fix', label: 'לתקן את השוט (התמונה תיווצר מחדש)' },
              { id: 'pause', label: 'השהה את הטייס' },
            ],
            recommended: 'keep',
            why: 'התמונה כבר אושרה. תיקון השוט פוסל אותה ומייצר חדשה',
            timed: false,
            items: heldList.map((x) => ({ label: `שוט ${x.number}`, link: page(s, 'storyboard') })),
            link,
          },
          { keep: [], fix: [{ do: 'storyboard.fix', items: heldList.map(({ shotId, note }) => ({ shotId, note })), approved: true }], pause: PAUSE },
        );
      }
      // כל הממצאים על שוטים שבחרת להשאיר: ממשיכים כמו אחרי בדיקה שעברה
      if (kept && !byShot.size && !global.length) {
        if (stopsOf(s).includes('storyboard'))
          return gate({ title: 'הסטורי בורד מוכן', text: `${shots(b.shots.length)}. השארת את השוטים עם התמונות המאושרות כמו שהם.`, recommended: 'approve', why: 'הממצאים שנשארו על שוטים שבחרת להשאיר', timed: false, more: false });
        return go('storyboard', `storyboard.approve:${b.board.id}:${b.artifact}`, 'הממצאים שנשארו על שוטים שבחרת להשאיר: מאשר וממשיך', { do: 'storyboard.approve' });
      }
    }
    if (byShot.size && rounds < budget)
      return go(
        'storyboard',
        `storyboard.fix:r${rounds + 1}`,
        `${shots(byShot.size)} לא עברו: מתקן (סבב ${rounds + 1} מתוך ${budget})`,
        { do: 'storyboard.fix', items: [...byShot].map(([shotId, notes]) => ({ shotId, note: notes.join('\n').slice(0, 1200) })) },
        'fix',
      );
    return gate({
      title: 'נשארו ממצאים בסטורי בורד',
      text: issuesText(fails).slice(0, 400),
      recommended: byShot.size ? 'more' : 'changes',
      why: `אחרי ${rounds} סבבי תיקון עוד יש ממצאים שפוסלים`,
      timed: false,
      more: byShot.size > 0,
    });
  }
  return gate({ title: 'הסטורי בורד צריך את העיניים שלך', text: b.report.summary.slice(0, 300), recommended: '', why: 'הבדיקה לא הייתה חד משמעית גם בפעם השנייה', timed: false, more: false });
}

/* ---------- 6. דמויות ולוק ---------- */

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const arr = (v: unknown): Array<Record<string, unknown>> => (Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object') : []);

function look(s: Snap): StepOut {
  const boardId = s.storyboard.board?.id ?? '';
  const prefix = `look:${boardId}:`;
  const mine = s.tasks.filter((t) => t.kind === 'look' && t.mine && s.actions.some((a) => a.key.startsWith(prefix) && a.data.taskId === t.id));
  const active = mine.find((t) => t.active);
  if (active) return wait('look', 'worker', 'Claude מחפש רפרנסים מאושרים לדמויות ולמוצר', { worker: 'agent' });
  const t = mine[0];
  if (chose(s, 'look:missing:', 'skip') || chose(s, 'ops:look:', 'skip')) return skipped('ממשיכים בלי רפרנסים נוספים');
  const link = page(s, 'storyboard');
  const request = (): Decision => {
    if (!s.workers.agent) return wait('look', 'worker', 'המחשב עם Claude לא מחובר, מחכה לו כדי לבנות דמויות ולוק', { worker: 'agent' });
    return go('look', `${prefix}a${tries(s, prefix) + 1}`, 'אוסף רפרנסים: קודם דמויות ומוצרים קיימים של הלקוח', { do: 'agent', kind: 'look', stage: 'look' });
  };
  if (!t) return s.look.needed ? request() : skipped(s.look.why || 'יש רפרנסים לכל השוטים');
  if (t.outcome === 'done' || t.outcome === 'partial') {
    const needs = str(t.data.needsOwner);
    const missing = arr(t.data.missing);
    if ((needs || missing.length) && !answers(s, `look:missing:${t.id}:`).length)
      return ask(
        s,
        'look',
        {
          key: `look:missing:${t.id}:1`,
          type: 'info',
          title: 'חסר חומר לדמויות או למוצר',
          text: (needs || missing.map((m) => `${str(m.what)}`).filter(Boolean).join(' · ')).slice(0, 360),
          options: [
            { id: 'again', label: 'הוספתי, חפש שוב', primary: true },
            { id: 'skip', label: 'תמשיך בלי' },
          ],
          recommended: 'again',
          why: 'בלי רפרנס מאושר הדמות והמוצר משתנים בין שוטים',
          timed: false,
          link,
        },
        { again: [], skip: [] },
      );
    if (answers(s, `look:missing:${t.id}:`).some((d) => d.chosen === 'again')) return request();
    const fresh = arr(t.data.characters).filter((c) => c.source === 'new');
    const stop = stopsOf(s).includes('look') || (s.policy.trust === 2 && fresh.length > 0 && !stopOff(s, 'look'));
    const gatePrefix = `look:gate:${t.id}:`;
    // "חפש או בנה מחדש": המשימה החדשה נשלחת מכאן (תחת look:<board>:aN), כדי שהשלב יחכה לה ויקרא את התוצאות שלה
    if (answers(s, gatePrefix).at(-1)?.chosen === 'again') return request();
    if (stop && !chose(s, gatePrefix, 'approve'))
      return ask(
        s,
        'look',
        {
          key: `${gatePrefix}${answers(s, gatePrefix).length + 1}`,
          type: 'gate',
          stop: 'look',
          title: fresh.length ? 'דמות חדשה לאישור' : 'הדמויות והלוק לאישור',
          text: fresh.length ? `נבנו דמויות חדשות: ${fresh.map((c) => str(c.name)).filter(Boolean).join(', ')}. כל הסרטון נשען עליהן.` : 'הרפרנסים מצורפים לשוטים.',
          options: [
            { id: 'approve', label: 'מאושר', primary: true },
            { id: 'again', label: 'חפש או בנה מחדש' },
          ],
          recommended: 'approve',
          why: fresh.length
            ? `לא נמצאה דמות קיימת שמתאימה${freeAhead(s) ? '. בלי תשובה ממשיך לתמונות באנלימיטד, בלי קרדיטים' : '. מה שבא אחרי עולה קרדיטים, אז מחכים לך'}`
            : 'מבוסס על חומרים קיימים של הלקוח',
          allowNote: true,
          chips: ['לא דומה', 'המוצר', 'גנרי', 'לא מה שביקשתי'],
          // דמות חדשה: ממשיכים לבד רק כשהתמונות וההנפשה שאחריה לא עולות קרדיט
          timed: !fresh.length || freeAhead(s),
          free: freeAhead(s),
          link,
        },
        { approve: [], again: [] },
      );
    return done(fresh.length ? `נבנו ${fresh.length} דמויות` : 'רפרנסים קיימים');
  }
  if (tries(s, prefix) < 2 + 2 * granted(s, 'ops:look:')) return request();
  return ops(s, 'look', 'look', 'איסוף הדמויות והלוק נכשל', (t.blockedBy[0]?.detail || t.result || 'המשימה לא הסתיימה.').slice(0, 260), { options: [{ id: 'skip', label: 'תמשיך בלי רפרנסים נוספים' }], effects: { skip: [] }, link });
}

/* ---------- 7. מושן גרפיק (נבנה בקוד) ---------- */

function motion(s: Snap): StepOut {
  const frames = s.images.items.filter((i) => i.kind === 'motion');
  const clips = s.animation.items.filter((i) => i.kind === 'motion');
  if (!frames.length && !clips.length) return skipped('אין שוטי מושן');
  const gaps = [...new Set([...frames, ...clips].filter((i) => !has(i) && i.status !== 'generating').map((i) => i.shotId))];
  const t = s.tasks.find((x) => x.kind === 'motion' && x.active);
  if (t) return { status: 'active', detail: 'Claude בונה את שוטי המושן בקוד' };
  if (!gaps.length) return done(`${shots(frames.length || clips.length)} מוכנים`);
  const n = tries(s, 'motion.make:');
  const last = lastAction(s, 'motion.make:');
  const stuck = last && sameSet(list(last.data.missing), gaps);
  if (n >= 2 + 2 * granted(s, 'ops:motion:') && stuck)
    return ops(s, 'motion', 'motion', 'שוטי המושן לא נבנו', (s.tasks.find((x) => x.kind === 'motion')?.result || 'המשימה הסתיימה בלי תוצרים.').slice(0, 260), { link: page(s, 'production') });
  if (!s.workers.agent) return wait('motion', 'worker', 'המחשב עם Claude לא מחובר, מחכה לו כדי לבנות את שוטי המושן', { worker: 'agent' });
  return go('motion', `motion.make:a${n + 1}`, `בונה ${shots(gaps.length)} של מושן גרפיק בקוד`, { do: 'agent', kind: 'motion', stage: 'motion', shotIds: gaps });
}

const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

/* ---------- 8–9. תמונות והנפשה ---------- */

const STAGE_HE: Record<MediaStage, string> = { images: 'תמונות', animation: 'הנפשה' };
const PAY_CODES = new Set(['upgrade_required', 'no_unlimited', 'credits_button']);

/** כמה תוספת ניסיונות לכל שוט הבעלים נתן */
const extraTries = (s: Snap, stage: MediaStage) => granted(s, `${stage}:stuck:`) * s.policy.shotRetries;
const redoCount = (s: Snap, stage: MediaStage, shotId: string) => s.actions.filter((a) => a.key.startsWith(`${stage}.redo:`) && list(a.data.shotIds).includes(shotId)).length;

/** שאלה על כסף: לעולם לא ממשיכה לבד */
function pay(s: Snap, stage: MediaStage | 'lipsync', topic: string, o: { title: string; text: string; credits: number; unlimited: boolean; unlimitedLabel?: string; why: string }): Decision {
  const prefix = `pay:${stage}:${topic}:`;
  const cap = Math.ceil((s.budget.spent + o.credits) * 1.1);
  // שוטי ליפסינק מונפשים גם הם (גיבוי אם הליפסינק נכשל או מדולג), אבל בסרט קליפ הליפסינק מחליף אותם: אומרים את זה לפני התשלום
  const lip = stage === 'animation' ? s.lipsync.items : [];
  const lipNote = lip.length ? `\nשוטים ${nums(lip)} מסומנים לליפסינק: ההנפשה שלהם היא גיבוי, ובסרט קליפ הליפסינק (תשלום נפרד) יחליף אותה.` : '';
  return ask(
    s,
    stage,
    {
      key: `${prefix}${answers(s, prefix).length + 1}`,
      type: 'payment',
      title: o.title,
      text: `${o.text}\nעלות משוערת: ${money(o.credits)}. נוצלו עד עכשיו ${money(s.budget.spent)} מתוך תקרה של ${s.budget.cap}.${lipNote}`,
      options: [
        { id: 'pay', label: `לאשר עד ${money(cap)}`, primary: true },
        ...(o.unlimited ? [{ id: 'unlimited', label: o.unlimitedLabel ?? 'לנסות באנלימיטד' }] : []),
        { id: 'pause', label: 'השהה את הטייס' },
      ],
      recommended: 'pay',
      why: o.why,
      cost: costOf(o.credits),
      timed: false,
      link: page(s, 'production'),
    },
    {
      pay: [{ do: 'policy.set', patch: { capCredits: Math.max(s.policy.capCredits, cap), ...(topic === 'blocked' ? { route: 'credits' as const } : {}) } }],
      ...(o.unlimited ? { unlimited: [] } : {}),
      pause: PAUSE,
    },
  );
}

/** באיזה ערוץ נוצר השוט: הדפדפן (אנלימיטד) או ה-CLI (קרדיטים) */
function channelOf(s: Snap, stage: MediaStage, i: StageItem): 'agent' | 'hf' {
  if (s.policy.route === 'credits') return 'hf';
  // פנים מונפשות באנלימיטד יוצאות ב-720p; כשיש תקרה — 1080p בקרדיטים
  if (stage === 'animation' && i.face && !chose(s, 'pay:animation:faces:', 'unlimited') && s.policy.capCredits > 0) return 'hf';
  return 'agent';
}

const sum = (items: StageItem[]) => Math.round(items.reduce((a, i) => a + i.credits, 0) * 100) / 100;

/** יצירת מה שחסר. null = הערוצים תפוסים, אין מה לשלוח עכשיו */
function dispatch(s: Snap, stage: MediaStage, missing: StageItem[], pilot: boolean): Decision | null {
  const runs = s.actions.filter((a) => a.key.startsWith(`${stage}.run:`));
  const agentBusy = s.tasks.some((t) => t.active && t.kind === 'hf_unlimited' && t.stage === stage);
  const hfBusy = s.hf.some((r) => r.active && r.stage === stage);

  // מודלים שרק הבעלים מריץ
  if (stage === 'animation') {
    const own = missing.filter((i) => i.ownerOnly);
    if (own.length && s.policy.ownerOnlyModels !== 'allow') {
      if (s.policy.ownerOnlyModels === 'replace')
        return go('animation', `animation.models:${keyHash(...own.map((i) => i.shotId))}`, `מחליף מודל בשוטים ${nums(own)}: רק אתה מריץ את המודל שנבחר להם`, { do: 'shots.model', shotIds: own.map((i) => i.shotId) });
      const prefix = `animation:models:${keyHash(...own.map((i) => i.shotId))}:`;
      if (!answers(s, prefix).some((d) => d.chosen === 'self'))
        return ask(
          s,
          'animation',
          {
            key: `${prefix}${answers(s, prefix).length + 1}`,
            type: 'choice',
            title: 'שוטים במודל שרק אתה מריץ',
            text: `שוטים ${nums(own)} מסומנים למודל שרק אתה מריץ (Seedance).`,
            options: [
              { id: 'replace', label: `להחליף ל-${replacementVideoModel(s.project.settings)}`, primary: true },
              { id: 'self', label: 'אני אריץ ואעלה' },
              { id: 'allow', label: 'הרשה לטייס להריץ' },
            ],
            recommended: 'replace',
            why: 'ככה ההפקה ממשיכה בלי לחכות לך',
            timed: false,
            link: page(s, 'storyboard'),
          },
          { replace: [{ do: 'policy.set', patch: { ownerOnlyModels: 'replace' } }], self: [], allow: [{ do: 'policy.set', patch: { ownerOnlyModels: 'allow' } }] },
        );
      missing = missing.filter((i) => !i.ownerOnly);
      if (!missing.length) return null;
    }
    // פנים באנלימיטד בלי תקרה: שאלה אחת עם הסכום
    const faces = missing.filter((i) => i.face);
    if (faces.length && s.policy.route === 'unlimited' && s.policy.capCredits <= 0 && !answers(s, 'pay:animation:faces:').length)
      return pay(s, stage, 'faces', {
        title: 'הנפשת פנים ב-1080p',
        text: `${shots(faces.length)} עם פנים (${nums(faces)}). באנלימיטד הפנים יוצאות ב-720p.`,
        credits: sum(faces),
        unlimited: true,
        unlimitedLabel: 'להנפיש באנלימיטד (720p)',
        why: 'פנים מונפשות יוצאות נקיות רק ב-1080p',
      });
  }

  for (const channel of ['hf', 'agent'] as const) {
    const items = missing.filter((i) => channelOf(s, stage, i) === channel);
    if (!items.length) continue;
    if (channel === 'hf' ? hfBusy : agentBusy) continue;
    const target = pilot ? items.slice(0, 1) : items;

    // ההרצה האחרונה בערוץ הזה: נחסמה, או לא ייצרה כלום פעמיים ברצף
    const mineRuns = runs.filter((a) => a.data.channel === channel);
    const last = mineRuns.at(-1);
    const lastTask = last ? s.tasks.find((t) => t.id === last.data.taskId) : undefined;
    const lastHf = last ? s.hf.find((r) => r.id === last.data.runId) : undefined;
    const blocked = channel === 'agent' && lastTask?.outcome === 'blocked' ? lastTask : null;
    if (blocked) {
      const code = blocked.blockedBy.find((b) => PAY_CODES.has(b.code))?.code ?? blocked.blockedBy[0]?.code ?? 'other';
      const detail = blocked.blockedBy.map((b) => b.detail).filter(Boolean).join(' · ') || blocked.result;
      if (PAY_CODES.has(code) && !answers(s, 'pay:' + stage + ':blocked:').some((d) => Date.parse(d.askedAt) >= Date.parse(blocked.finishedAt ?? blocked.requestedAt)))
        return pay(s, stage, 'blocked', {
          title: 'אנלימיטד לא זמין בהיגספילד',
          text: `${STAGE_HE[stage]}: ${detail}`.slice(0, 260),
          credits: sum(target),
          unlimited: true,
          unlimitedLabel: 'לנסות שוב באנלימיטד',
          why: 'בלי אנלימיטד או קרדיטים אין מי שייצר את השוטים',
        });
      if (!PAY_CODES.has(code)) {
        const topic = `${stage}.blocked:${blocked.id}`;
        if (!answers(s, `ops:${topic}:`).length)
          return ops(s, stage, topic, code === 'chrome_offline' ? 'Chrome לא מחובר' : code === 'not_logged_in' ? 'היגספילד לא מחובר' : code === 'captcha' ? 'היגספילד מבקש אימות' : 'היצירה נחסמה', detail.slice(0, 260) || 'צריך אותך רגע במחשב.', { link: page(s, 'production') });
      }
    }
    let stalled = 0;
    for (let k = mineRuns.length - 1; k >= 0; k--) {
      const next = mineRuns[k + 1];
      const after = next ? list(next.data.missing) : items.map((i) => i.shotId);
      const redone = s.actions.some((a) => a.key.startsWith(`${stage}.redo:`) && a.at >= mineRuns[k].at && (!next || a.at <= next.at));
      if (!redone && list(mineRuns[k].data.missing).every((id) => after.includes(id)) && !(pilotOnly(mineRuns[k]) && after.length < list(mineRuns[k].data.missing).length)) stalled++;
      else break;
    }
    const topic = `${stage}.run.${channel}`;
    if (stalled >= 2 * (1 + granted(s, `ops:${topic}:`))) {
      const why = channel === 'hf' ? lastHf?.error : lastTask?.result;
      return ops(s, stage, topic, `${STAGE_HE[stage]}: ההרצה לא ייצרה תוצרים`, (why || `שתי הרצות הסתיימו ועוד חסרים שוטים ${nums(items)}.`).slice(0, 260), { link: page(s, 'production') });
    }

    if (channel === 'hf') {
      const over = target.find((i) => i.credits > s.policy.maxJobCredits);
      if (over) {
        const prefix = `pay:${stage}:job:`;
        return ask(
          s,
          stage,
          {
            key: `${prefix}${answers(s, prefix).length + 1}`,
            type: 'payment',
            title: 'שוט יקר במיוחד',
            text: `שוט ${over.number} יעלה ${money(over.credits)}. התקרה לשוט בודד היא ${s.policy.maxJobCredits}.`,
            options: [
              { id: 'pay', label: `לאשר שוטים עד ${money(Math.ceil(over.credits))}`, primary: true },
              { id: 'pause', label: 'השהה את הטייס' },
            ],
            recommended: 'pay',
            why: 'מעל התקרה לשוט בודד תמיד שואלים',
            cost: costOf(over.credits),
            timed: false,
            link: page(s, 'storyboard'),
          },
          { pay: [{ do: 'policy.set', patch: { maxJobCredits: Math.ceil(over.credits) } }], pause: PAUSE },
        );
      }
      const est = sum(target);
      if (est > s.budget.left + 1e-6)
        return pay(s, stage, 'cap', {
          title: s.budget.cap > 0 ? 'התקרה לא מספיקה' : 'נדרש אישור לקרדיטים',
          text: `${STAGE_HE[stage]}: ${shots(target.length)} (${nums(target)}).`,
          credits: est,
          unlimited: false,
          why: 'בלי תקרה מספיקה אני לא מוציא קרדיטים',
        });
      if (s.budget.daily > 0 && s.budget.today + est > s.budget.daily + 1e-6) return wait(stage, 'owner', `התקציב היומי (${s.budget.daily} קרדיטים) נוצל. ממשיך מחר`, { retrySec: 1800 });
      if (!s.workers.hf) return wait(stage, 'worker', 'העובד של היגספילד במחשב לא מחובר, מחכה לו', { worker: 'hf' });
      const group = stage === 'animation' && s.policy.route === 'unlimited' ? ('faces' as const) : ('all' as const);
      // השוטים נשלחים במפורש: ההרצה מייצרת בדיוק את מה שנבדק ותומחר כאן (ולא שוט שהבעלים לקח על עצמו)
      return go(stage, `${stage}.run:${runs.length + 1}`, `${STAGE_HE[stage]} בקרדיטים: ${pilot ? 'פיילוט, שוט אחד' : shots(target.length)} (${money(est)})`, {
        do: 'hf',
        stage,
        scope: pilot ? 'pilot' : 'all',
        group,
        shotIds: target.map((i) => i.shotId),
        track: items.map((i) => i.shotId),
        ...(stage === 'animation' ? { faceResolution: '1080p', custom: true } : {}),
      });
    }

    // אנלימיטד בדפדפן: אם בדיקת הטיסה האחרונה מצאה חסימה — בודקים שוב לפני ששולחים
    const flight = s.tasks.find((t) => t.kind === 'flight');
    if (flight?.active) return wait(stage, 'worker', 'בודק שהדפדפן והיגספילד מוכנים', { worker: 'agent' });
    if (!s.workers.agent) return wait(stage, 'worker', 'המחשב עם Claude לא מחובר, מחכה לו', { worker: 'agent' });
    if (flight && flight.outcome === 'blocked' && !answers(s, 'ops:flight:').some((d) => d.chosen === 'ignore')) {
      const n = tries(s, 'flight:');
      if (n < 2 + granted(s, 'ops:flight:')) return go(stage, `flight:${n + 1}`, 'בודק שוב שהדפדפן והיגספילד מוכנים', { do: 'agent', kind: 'flight', stage: 'flight' }, 'qa');
      return ops(s, stage, 'flight', 'המחשב לא מוכן להפקה', flight.blockedBy.map((b) => b.detail || b.code).join(' · ').slice(0, 260) || 'בדיקת המוכנות נכשלה.', { options: [{ id: 'ignore', label: 'תמשיך בכל זאת' }], effects: { ignore: [] }, retryLabel: 'תיקנתי, בדוק שוב' });
    }
    // בהנפשה השוטים נשלחים במפורש (בלי שוטי פנים שבקרדיטים ובלי שוטים שהבעלים מריץ בעצמו).
    // בתמונות לא: רשימת שוטים מעבירה את ההוראות למצב תיקון מהיר, ובתמונות כל החסרים הם של הערוץ הזה
    return go(stage, `${stage}.run:${runs.length + 1}`, `${STAGE_HE[stage]} באנלימיטד: ${pilot ? 'פיילוט, שוט אחד' : shots(target.length)}`, {
      do: 'agent',
      kind: 'hf_unlimited',
      stage,
      scope: pilot ? 'pilot' : 'all',
      ...(stage === 'animation' ? { shotIds: target.map((i) => i.shotId) } : {}),
      track: items.map((i) => i.shotId),
    });
  }
  return null;
}
const pilotOnly = (a: { data: Record<string, unknown> }) => a.data.scope === 'pilot';

/* ---------- מעבר ריאליזם על תמונות שכבר אושרו ---------- */

const PICK_HE: Record<ShotPick, string> = { keep: 'להשאיר', upgrade: 'לשדרג', redo: 'מחדש' };
const REANIMATE_NOTE = 'יש לשוט הנפשה: בשדרוג או בתמונה חדשה היא תיווצר מחדש (עלות לפי המסלול)';

/**
 * מעבר ריאליזם (policy.realismPass, רק הבעלים מדליק): כל תמונה שעברה (מאושרת או מוכנה עם QA עובר) ועוד לא נבדקה —
 * סוכן בודק אותה ב-100% מול רשימת הריאליזם וכותב keep / upgrade / redo. אחר כך שאלה אחת לבעלים, בלי המשך אוטומטי,
 * עם בחירה לכל שוט. שוט שהוחלט עליו לא נשאל שוב, וטייק שנוצר מהבחירה עובר רק QA ותחנת התמונות.
 * null = אין מה לעשות במעבר.
 */
function realismBlock(s: Snap, items: StageItem[], skip: (i: StageItem) => boolean): Decision | null {
  if (!s.policy.realismPass) return null;
  const cands = items.filter((i) => i.kind === 'gen' && !i.manual && !!i.mediaId && ok(i) && !i.realismFollowup && !skip(i));
  if (!cands.length) return null;
  const link = page(s, 'production');
  const unchecked = cands.filter((i) => !i.realism);
  if (unchecked.length) {
    if (s.tasks.some((t) => t.active && t.kind === 'realism')) return wait('images', 'worker', `בודק ריאליזם ב-100% ל${shots(unchecked.length)}`, { worker: 'agent' });
    const prefix = 'images.realism:';
    const runs = s.actions.filter((a) => a.key.startsWith(prefix));
    const ids = unchecked.map((i) => i.shotId);
    if (runs.filter((a) => sameSet(list(a.data.missing), ids)).length >= 2 * (1 + granted(s, 'ops:images.realism:')))
      return ops(s, 'images', 'images.realism', 'בדיקת הריאליזם לא הושלמה', (s.tasks.find((t) => t.kind === 'realism')?.result || `שוטים ${nums(unchecked)} נשארו בלי בדיקת ריאליזם.`).slice(0, 260), { link });
    if (!s.workers.agent) return wait('images', 'worker', 'המחשב עם Claude לא מחובר, מחכה לו כדי לבדוק ריאליזם', { worker: 'agent' });
    return go('images', `${prefix}${runs.length + 1}`, `מעבר ריאליזם: בודק ${shots(unchecked.length)} ב-100% מול רשימת הריאליזם`, { do: 'agent', kind: 'realism', stage: 'images', shotIds: ids, track: ids }, 'qa');
  }
  const open = cands.filter((i) => i.realism && !i.realism.decision);
  if (!open.length) return null;
  const prefix = `images:realism:${keyHash(...open.map((i) => i.mediaId))}:`;
  // לשוט שכבר יש הנפשה: שדרוג או תמונה חדשה פוסלים אותה, והיא תיווצר מחדש מהתמונה החדשה
  const animated = new Set(s.animation.items.filter((i) => !!i.mediaId && (i.status === 'ready' || i.status === 'approved')).map((i) => i.shotId));
  const again = open.filter((i) => animated.has(i.shotId));
  const line = (i: StageItem) => {
    const r = i.realism!;
    return `שוט ${i.number} · ${PICK_HE[r.verdict]} (${r.severity}/10)${r.issues.length ? `: ${r.issues.slice(0, 3).join(', ')}` : ''}`;
  };
  return ask(
    s,
    'images',
    {
      key: `${prefix}${answers(s, prefix).length + 1}`,
      type: 'choice',
      title: 'מעבר ריאליזם: מה לעשות בכל שוט',
      text: `${open.map(line).join('\n')}${again.length ? `\nלשוטים ${nums(again)} כבר יש הנפשה: בשדרוג או בתמונה חדשה היא תיווצר מחדש (עלות לפי המסלול)` : ''}`.slice(0, 900),
      options: [
        { id: 'apply', label: 'לבצע לפי הבחירה בכל שוט', primary: true },
        { id: 'keep', label: 'להשאיר את כולן' },
        { id: 'pause', label: 'השהה את הטייס' },
      ],
      recommended: 'apply',
      why: 'שדרוג או תמונה חדשה מחליפים תמונה שכבר אושרה, ולכן רק אתה בוחר',
      allowNote: true,
      timed: false,
      shots: open.map((i) => ({
        shotId: i.shotId,
        number: i.number,
        pick: i.realism!.verdict,
        detail: `${line(i)}${i.realism!.proposal ? `\nהצעה: ${i.realism!.proposal}` : ''}${animated.has(i.shotId) ? `\n${REANIMATE_NOTE}` : ''}`.slice(0, 700),
      })),
      shotPicks: (['upgrade', 'redo', 'keep'] as const).map((id) => ({ id, label: PICK_HE[id] })),
      items: open.slice(0, 12).map((i) => ({ label: `שוט ${i.number}`, link: `/api/media/${i.mediaId}/file` })),
      link,
    },
    {
      apply: [{ do: 'realism.apply', items: open.map((i) => ({ shotId: i.shotId, mediaId: i.mediaId!, number: i.number, verdict: i.realism!.verdict, proposal: i.realism!.proposal })) }],
      keep: [{ do: 'realism.apply', items: open.map((i) => ({ shotId: i.shotId, mediaId: i.mediaId!, number: i.number, verdict: i.realism!.verdict, proposal: i.realism!.proposal })), all: 'keep' }],
      pause: PAUSE,
    },
  );
}

function mediaStep(s: Snap, stage: MediaStage): StepOut {
  const st = s[stage];
  const he = STAGE_HE[stage];
  const link = page(s, 'production');
  const items = st.items;
  if (!items.length) return ops(s, stage, `${stage}.empty`, 'אין שוטים בסטורי בורד', 'הסטורי בורד המאושר ריק.', { link: page(s, 'storyboard') });
  // מעבר ריאליזם גם על תמונות שהשלב שלהן כבר אושר
  if (st.gate && stage === 'images') {
    const ownerFixed = new Set(s.actions.filter((a) => a.data.ownerFix === stage).flatMap((a) => list(a.data.mediaIds)));
    const r = realismBlock(s, items, (i) => !!i.mediaId && ownerFixed.has(i.mediaId));
    if (r) return r;
  }
  if (st.gate) return done(`${shots(items.length)}, מאושרות`.replace('מאושרות', stage === 'images' ? 'התמונות אושרו' : 'ההנפשות אושרו'));

  const selfRun = chose(s, 'animation:models:', 'self');
  // "אני אתקן ואעלה": הטייקים האלה אצל הבעלים עד שעולה גרסה חדשה לשוט
  const byOwner = new Set(s.actions.filter((a) => a.data.ownerFix === stage).flatMap((a) => list(a.data.mediaIds)));
  const ownerFix = (i: StageItem) => !!i.mediaId && byOwner.has(i.mediaId);
  const isManual = (i: StageItem) => i.kind === 'manual' || ownerFix(i) || (stage === 'animation' && i.ownerOnly && selfRun && s.policy.ownerOnlyModels === 'ask');
  const gen = items.filter((i) => i.kind === 'gen' && !isManual(i));
  const missing = gen.filter((i) => !has(i) && i.status !== 'generating');
  const bad = items.filter((i) => i.status === 'ready' && i.qa === 'fail' && !ownerFix(i));
  const unjudged = items.filter((i) => i.status === 'ready' && !i.qa && !ownerFix(i));
  const unsure = items.filter((i) => i.status === 'ready' && i.qa === 'unsure' && !ownerFix(i));

  // 1. שוטים שנפסלו: מסמנים לתיקון עם הממצא (לפני שממשיכים לשוטים חדשים — שיטה שנכשלה לא ממשיכים איתה לכל הסרט)
  const limit = s.policy.shotRetries + extraTries(s, stage);
  const redo = bad.filter((i) => i.kind !== 'manual' && !i.manual && redoCount(s, stage, i.shotId) < limit);
  const spent = bad.filter((i) => !redo.includes(i));
  const busyTask = s.tasks.find((t) => t.active && t.stage === stage && (t.kind === 'hf_unlimited' || t.kind === 'qa'));
  const busyHf = s.hf.find((r) => r.active && r.stage === stage);
  const motionTask = s.tasks.find((t) => t.active && t.kind === 'motion');
  if (redo.length && !busyTask && !busyHf) {
    const genRedo = redo.filter((i) => i.kind === 'gen');
    const codeRedo = redo.filter((i) => i.kind === 'motion');
    const n = tries(s, `${stage}.redo:`);
    if (genRedo.length)
      return go(stage, `${stage}.redo:r${n + 1}`, `נפסלו בבדיקה שוטים ${nums(genRedo)}: מסמן ליצירה מחדש עם הממצא`, { do: 'media.redo', items: genRedo.map((i) => ({ mediaId: i.mediaId!, shotId: i.shotId, note: i.qaNote })) }, 'fix');
    if (codeRedo.length && !motionTask) {
      if (!s.workers.agent) return wait(stage, 'worker', 'המחשב עם Claude לא מחובר, מחכה לו כדי לתקן שוטי מושן', { worker: 'agent' });
      return go(
        stage,
        `${stage}.redo:r${n + 1}`,
        `שוטי מושן ${nums(codeRedo)} נפסלו בבדיקה: בונה מחדש`,
        { do: 'agent', kind: 'motion', stage: 'motion', shotIds: codeRedo.map((i) => i.shotId), note: codeRedo.map((i) => `שוט ${i.number}: ${i.qaNote}`).join('\n').slice(0, 900), input: { redo: codeRedo.map((i) => ({ shotId: i.shotId, mediaId: i.mediaId, note: i.qaNote })) } },
        'fix',
      );
    }
  }

  // 2. מה שחסר: פיילוט של שוט אחד עד שהשיטה עברה בדיקה, ואז השאר
  if (missing.length && !spent.length) {
    const proven = gen.some(ok);
    const pilot = !proven && gen.length > 2;
    const pilotPending = pilot && gen.some((i) => i.status === 'ready');
    if (!pilotPending) {
      const d = dispatch(s, stage, missing, pilot);
      if (d) return d;
    }
  }
  if (busyTask || busyHf) {
    const what = busyTask?.kind === 'qa' ? `בודק ${he} ברזולוציה מלאה` : busyHf ? `${he} בקרדיטים: ${busyHf.done}/${busyHf.total}` : `${he} באנלימיטד${busyTask?.expected ? `: ${busyTask.produced ?? 0}/${busyTask.expected}` : ''}`;
    return wait(stage, 'worker', what, { worker: busyTask ? 'agent' : 'hf' });
  }

  // 3. בדיקה: השופט הוא לא מי שייצר
  if (unjudged.length) {
    const prefix = `${stage}.qa:`;
    const runs = s.actions.filter((a) => a.key.startsWith(prefix));
    const last = runs.at(-1);
    const same = !!last && sameSet(list(last.data.missing), unjudged.map((i) => i.shotId));
    if (same && runs.filter((a) => sameSet(list(a.data.missing), unjudged.map((i) => i.shotId))).length >= 2 * (1 + granted(s, `ops:${stage}.qa:`)))
      return ops(s, stage, `${stage}.qa`, `בדיקת ה${he} לא הושלמה`, (s.tasks.find((t) => t.kind === 'qa' && t.stage === stage)?.result || `שוטים ${nums(unjudged)} נשארו בלי בדיקה.`).slice(0, 260), { link });
    if (!s.workers.agent) return wait(stage, 'worker', `המחשב עם Claude לא מחובר, מחכה לו כדי לבדוק ${he}`, { worker: 'agent' });
    return go(stage, `${prefix}${runs.length + 1}`, `בודק ${shots(unjudged.length)} ברזולוציה מלאה`, { do: 'agent', kind: 'qa', stage }, 'qa');
  }
  if (unsure.length) {
    const recheckKey = `${stage}.recheck:${keyHash(...unsure.map((i) => i.mediaId))}`;
    if (!s.actions.some((a) => a.key === recheckKey)) {
      if (!s.workers.agent) return wait(stage, 'worker', `המחשב עם Claude לא מחובר, מחכה לו כדי לבדוק ${he}`, { worker: 'agent' });
      return go(stage, recheckKey, `בדיקה חוזרת לשוטים ${nums(unsure)}: הראשונה לא הייתה ודאית`, { do: 'agent', kind: 'qa', stage, shotIds: unsure.map((i) => i.shotId) }, 'qa');
    }
  }

  // 4. שוטים שהבעלים מספק
  const owed = items.filter((i) => isManual(i) && (!has(i) || ownerFix(i)));
  if (owed.length && !missing.length) {
    const prefix = `manual:${stage}:${keyHash(...owed.map((i) => i.shotId))}:`;
    const canMake = owed.every((i) => i.kind === 'manual');
    return ask(
      s,
      stage,
      {
        key: `${prefix}${answers(s, prefix).length + 1}`,
        type: 'info',
        title: 'שוטים שמחכים לחומר ממך',
        text: `שוטים ${nums(owed)} לא נוצרים במודל. העלה ${stage === 'images' ? 'תמונה' : 'קליפ'} לכל אחד.`,
        options: [{ id: 'retry', label: 'העליתי', primary: true }, ...(canMake ? [{ id: 'generate', label: 'תייצר אותם במודל' }] : [])],
        recommended: 'retry',
        why: 'בסטורי בורד הם מסומנים כחומר מצולם או ידני',
        timed: false,
        link,
      },
      { retry: [], ...(canMake ? { generate: [{ do: 'shots.model', shotIds: owed.map((i) => i.shotId) }] } : {}) },
    );
  }

  // 5. נגמרו הניסיונות, או לא ודאי פעמיים: הבעלים מחליט
  const decide = [...spent, ...unsure];
  if (decide.length && !missing.length) {
    const prefix = `${stage}:stuck:${keyHash(...decide.map((i) => i.mediaId))}:`;
    return ask(
      s,
      stage,
      {
        key: `${prefix}${answers(s, prefix).length + 1}`,
        type: 'choice',
        title: `${he}: שוטים שצריכים החלטה שלך`,
        text: decide.map((i) => `שוט ${i.number}: ${i.qaNote || 'הבדיקה לא ודאית'}`).join('\n').slice(0, 500),
        options: [
          { id: 'retry', label: 'עוד ניסיונות', primary: spent.length > 0 },
          { id: 'accept', label: 'לקבל כמו שהם' },
          { id: 'manual', label: 'אני אתקן ואעלה' },
        ],
        recommended: spent.length ? 'retry' : '',
        why: spent.length ? `${s.policy.shotRetries} ניסיונות לא עברו בדיקה` : 'הבדיקה לא הייתה ודאית פעמיים',
        allowNote: true,
        chips: [...REASON_CHIPS],
        timed: false,
        items: decide.slice(0, 8).map((i) => ({ label: `שוט ${i.number}`, link: `/api/media/${i.mediaId}/file` })),
        link,
      },
      {
        retry: [{ do: 'answer.fix', target: stage, shots: decide.map((i) => ({ shotId: i.shotId, number: i.number, mediaId: i.mediaId })) }],
        accept: [{ do: 'media.accept', mediaIds: decide.map((i) => i.mediaId!).filter(Boolean) }],
        manual: [{ do: 'mark', data: { ownerFix: stage, mediaIds: decide.map((i) => i.mediaId!).filter(Boolean) } }],
      },
    );
  }
  if (decide.length && missing.length) {
    // הפיילוט נפסל עד שנגמרו הניסיונות: לא שורפים את שאר השוטים על אותה שיטה
    const prefix = `${stage}:stuck:pilot:${keyHash(...decide.map((i) => i.mediaId))}:`;
    return ask(
      s,
      stage,
      {
        key: `${prefix}${answers(s, prefix).length + 1}`,
        type: 'choice',
        title: `${he}: הפיילוט לא עובר`,
        text: decide.map((i) => `שוט ${i.number}: ${i.qaNote || 'הבדיקה לא ודאית'}`).join('\n').slice(0, 400),
        options: [
          { id: 'retry', label: 'עוד ניסיונות', primary: true },
          { id: 'accept', label: 'לקבל ולהמשיך לשאר' },
          { id: 'pause', label: 'השהה את הטייס' },
        ],
        recommended: 'retry',
        why: 'לא ממשיכים לכל השוטים לפני שהשיטה עברה בשוט אחד',
        allowNote: true,
        chips: [...REASON_CHIPS],
        timed: false,
        items: decide.slice(0, 8).map((i) => ({ label: `שוט ${i.number}`, link: `/api/media/${i.mediaId}/file` })),
        link,
      },
      {
        retry: [{ do: 'answer.fix', target: stage, shots: decide.map((i) => ({ shotId: i.shotId, number: i.number, mediaId: i.mediaId })) }],
        accept: [{ do: 'media.accept', mediaIds: decide.map((i) => i.mediaId!).filter(Boolean) }],
        pause: PAUSE,
      },
    );
  }
  if (missing.length) return wait(stage, 'worker', `${he}: ${shots(missing.length)} בדרך`, { worker: 'agent' });
  if (items.some((i) => i.status === 'generating')) return wait(stage, 'job', `${he} בתהליך יצירה`);
  if (motionTask || items.some((i) => i.kind === 'motion' && !has(i))) return wait(stage, 'worker', 'מחכה לשוטי המושן', { worker: 'agent' });
  if (!items.every(ok)) return wait(stage, 'owner', `${he}: מחכה להחלטה על השוטים שנשארו`);

  // 6. הכל עבר
  const hash = keyHash(...items.map((i) => i.mediaId));
  if (stage === 'animation') return go('animation', `animation.approve:${hash}`, `כל ההנפשות (${items.length}) עברו בדיקה: ממשיך לסאונד`, { do: 'stage.approve', stage: 'animation' });
  const realism = realismBlock(s, items, ownerFix);
  if (realism) return realism;
  const take = provisionalTake(s);
  // מעבר ריאליזם דלוק: תחנת התמונות תמיד עוצרת ומחכה לך (גם כשהורדת אותה, וגם כשההמשך חינם)
  const realismOn = s.policy.realismPass;
  if (!realismOn && !stopsOf(s).includes('images')) return go('images', `images.approve:${hash}`, `כל התמונות (${items.length}) עברו בדיקה: ממשיך להנפשה`, { do: 'stage.approve', stage: 'images' });
  const credits = animationCost(s);
  // בלי תשובה אחרי שעה: ממשיכים להנפשה רק כשהיא לא עולה קרדיט. אם ההמשך עולה כסף — מחכים לך
  const free = freeAhead(s) && !realismOn;
  const prefix = `images:${hash}:`;
  return ask(
    s,
    'images',
    {
      key: `${prefix}${answers(s, prefix).length + 1}`,
      type: 'gate',
      stop: 'images',
      title: 'התמונות מוכנות, לפני הנפשה',
      text: `${shots(items.length)} עברו בדיקה${take ? `, וקריינות טייק ${take.version}` : ''}. ההנפשה: ${credits > 0 ? money(credits) : 'באנלימיטד, בלי קרדיטים'}.`,
      options: [
        { id: 'approve', label: 'מאושר, להנפיש', primary: true },
        { id: 'changes', label: 'תקן שוטים' },
        { id: 'pause', label: 'השהה את הטייס' },
      ],
      recommended: 'approve',
      why: free
        ? 'כל התמונות עברו בדיקה ברזולוציה מלאה. בלי תשובה ממשיך להנפשה באנלימיטד, בלי קרדיטים'
        : realismOn
          ? 'כל התמונות עברו בדיקה ומעבר ריאליזם. במעבר ריאליזם התחנה מחכה לך'
          : 'כל התמונות עברו בדיקה ברזולוציה מלאה. ההנפשה עולה קרדיטים, אז מחכים לך',
      cost: costOf(credits),
      allowNote: true,
      chips: [...REASON_CHIPS],
      timed: free,
      free,
      items: [...items.map((i) => ({ label: `שוט ${i.number}`, link: `/api/media/${i.mediaId}/file` })), ...(take ? [{ label: `קריינות טייק ${take.version}`, link: `/api/media/${take.mediaId}/file` }] : [])],
      link,
    },
    {
      approve: [{ do: 'stage.approve', stage: 'images' }, ...(take ? [{ do: 'voice.pick', mediaId: take.mediaId } as Action] : [])],
      changes: [{ do: 'answer.fix', target: 'images', shots: items.map((i) => ({ shotId: i.shotId, number: i.number, mediaId: i.mediaId })) }],
      pause: PAUSE,
    },
  );
}

/** טייק קריינות שמחכה לאישור בתחנת התמונות (עוד לא אושר) */
function provisionalTake(s: Snap) {
  const v = s.voice;
  if (!v.needed) return null;
  const usable = v.takes.filter((t) => (t.status === 'ready' || t.status === 'approved') && (t.current || t.manual));
  if (usable.some((t) => t.approved)) return null;
  return usable.find((t) => t.manual) ?? usable.find((t) => t.mediaId === v.best?.mediaId) ?? usable.find((t) => t.qa?.verdict === 'pass') ?? usable[0] ?? null;
}

/**
 * הטייק שבסרטון (המאושר במערכת), והאם הבעלים אישר אותו בעצמו: העלאה ידנית, "מאושר" בתחנת הקריינות,
 * או "מאושר" בתחנת התמונות כשהטייק הוצג בה. אחרת הוא נכנס זמנית, ואישור הסרטון הסופי מאשר אותו.
 */
export function filmTake(s: Snap): { take: Snap['voice']['takes'][number]; byOwner: boolean } | null {
  if (!s.voice.needed) return null;
  const take = s.voice.takes.find((t) => t.approved);
  if (!take) return null;
  // השלכה של תשובה נרשמת ביומן כ-ans:<מזהה ההחלטה>:<n>; רק תשובה של אדם (לא "עבר הזמן") נחשבת אישור
  const human = new Set(s.decisions.filter((d) => d.answeredAt && (d.by === 'owner' || d.by === 'operator')).map((d) => d.id));
  const byOwner =
    take.manual ||
    s.actions.some((a) => a.key.startsWith('ans:') && human.has(a.key.split(':')[1]) && (a.data.mediaId === take.mediaId || a.data.voiceApproved === take.mediaId));
  return { take, byOwner };
}

/** כמה קרדיטים ההנפשה תעלה לפי המדיניות הנוכחית */
export function animationCost(s: Snap) {
  const todo = s.animation.items.filter((i) => i.kind === 'gen' && !has(i));
  return sum(todo.filter((i) => channelOf(s, 'animation', i) === 'hf'));
}

/* ---------- 9א. ליפסינק (Intone) ---------- */

/** תקרות לשוט ליפסינק שהבעלים יכול לבחור כשהמחיר לא ידוע */
export const LIPSYNC_CEILINGS = [25, 50, 100] as const;

/** טייק הקריינות שהליפסינק נחתך ממנו: המאושר, אחרת הטייק שמחכה לאישור בתחנת התמונות */
function lipsyncTake(s: Snap) {
  return s.voice.takes.find((t) => t.approved) ?? provisionalTake(s);
}

/**
 * שוט שבו דמות אומרת את הקריינות למצלמה: קטע הקריינות של השוט (נחתך בשקט), ואז Intone בקרדיטים
 * עם התמונה המאושרת. המחיר לא ידוע מראש — לא מנחשים: הבעלים קובע תקרה לשוט (שאלת תשלום בלי המשך אוטומטי).
 * פיילוט של שוט אחד, בדיקה (שפתיים, צורת פה, זהות, בלי סחיפת פנים), עצירה אצל הבעלים, ורק אז השאר.
 */
function lipsync(s: Snap): StepOut {
  const items = s.lipsync.items;
  if (!items.length) return skipped('אין שוטי ליפסינק');
  if (chose(s, 'ops:lipsync.', 'skip') || chose(s, 'lipsync:pilot:', 'skip') || chose(s, 'pay:lipsync:price:', 'skip') || chose(s, 'pay:lipsync:real:', 'skip')) return skipped('ממשיכים בלי ליפסינק');
  const link = page(s, 'production');
  if (!s.voice.needed) return skipped('אין קריינות לליפסינק');
  const take = lipsyncTake(s);
  if (!take) return wait('lipsync', 'owner', 'אין עדיין טייק קריינות לסרטון, הליפסינק מחכה לו');
  const noFrame = items.filter((i) => !i.frameOk);
  if (noFrame.length) return wait('lipsync', 'owner', `שוטי ליפסינק ${nums(noFrame)}: אין תמונה מאושרת`);

  // 1. קטע קריינות לכל שוט, מהטייק שבסרטון
  const stale = items.filter((i) => !i.segment || i.segment.voTake !== take.mediaId || i.segment.status !== 'ready');
  const busyHf = s.hf.find((r) => r.active && r.stage === 'lipsync');
  if (stale.length) {
    // ליפסינק שרץ עכשיו נוצר מהקטע הקודם: מחכים שייגמר, ואז החיתוך החדש פוסל אותו
    if (busyHf) return wait('lipsync', 'worker', `ליפסינק בקרדיטים: ${busyHf.done}/${busyHf.total}`, { worker: 'hf' });
    const job = activeJob(s, 'vo.segment');
    if (job) return waitJob('lipsync', job, `חותך קטעי קריינות ל${shots(stale.length)}`);
    const prefix = `lipsync.seg:${take.mediaId}:`;
    const n = tries(s, prefix);
    if (n >= 2 + 2 * granted(s, 'ops:lipsync.seg:'))
      return ops(s, 'lipsync', 'lipsync.seg', 'חיתוך קטעי הקריינות לליפסינק נכשל', (lastFailed(s, 'vo.segment')?.lastError || `שוטים ${nums(stale)} בלי קטע קריינות נקי.`).slice(0, 260), {
        options: [{ id: 'skip', label: 'להמשיך בלי ליפסינק' }],
        effects: { skip: [] },
        link,
      });
    return go('lipsync', `${prefix}a${n + 1}`, `חותך את קטע הקריינות של ${shots(stale.length)} (רק בשקט)`, { do: 'lipsync.segments', voMediaId: take.mediaId, shotIds: stale.map((i) => i.shotId) });
  }

  const has2 = (i: LipsyncItem) => i.status === 'ready' || i.status === 'approved';
  const ok2 = (i: LipsyncItem) => i.status === 'approved' || (i.status === 'ready' && i.qa === 'pass');
  const busyQa = s.tasks.find((t) => t.active && t.kind === 'qa' && t.stage === 'lipsync');
  const missing = items.filter((i) => !has2(i) && i.status !== 'generating');
  const bad = items.filter((i) => i.status === 'ready' && i.qa === 'fail');
  const unjudged = items.filter((i) => i.status === 'ready' && !i.qa);
  const unsure = items.filter((i) => i.status === 'ready' && i.qa === 'unsure');
  const redoCount2 = (shotId: string) => s.actions.filter((a) => a.key.startsWith('lipsync.redo:') && list(a.data.shotIds).includes(shotId)).length;
  const limit = s.policy.shotRetries + granted(s, 'lipsync:stuck:') * s.policy.shotRetries;

  // 2. נפסלו בבדיקה: טייק חדש עם הממצא (בתוך מספר הניסיונות)
  const redo = bad.filter((i) => !i.manual && redoCount2(i.shotId) < limit);
  const spent = bad.filter((i) => !redo.includes(i));
  if (redo.length && !busyHf && !busyQa)
    return go('lipsync', `lipsync.redo:r${tries(s, 'lipsync.redo:') + 1}`, `ליפסינק נפסל בבדיקה בשוטים ${nums(redo)}: טייק חדש עם הממצא`, { do: 'media.redo', items: redo.map((i) => ({ mediaId: i.mediaId!, shotId: i.shotId, note: i.qaNote })) }, 'fix');

  // 3. מה שחסר: פיילוט של שוט אחד, עצירה אצלך, ואז השאר
  const proven = items.some(ok2);
  const pilotNeeded = !proven && items.length > 1;
  // פיילוט שעוד בדרך (נוצר או מחכה לבדיקה): לא מתחילים שוט נוסף
  const pilotPending = pilotNeeded && items.some((i) => i.status === 'ready' || i.status === 'generating');
  const pilotItem = items.find(ok2);
  const pilotOk = !pilotNeeded && (items.length <= 1 || chose(s, 'lipsync:pilot:', 'continue'));
  if (missing.length && !spent.length && !busyHf && !pilotPending && (pilotNeeded || pilotOk)) {
    const target = pilotNeeded ? missing.slice(0, 1) : missing;
    const per = s.policy.lipsyncCredits;
    // המחיר לא ידוע: הבעלים קובע תקרה לשוט, בלי המשך אוטומטי
    if (per <= 0) {
      const prefix = 'pay:lipsync:price:';
      return ask(
        s,
        'lipsync',
        {
          key: `${prefix}${answers(s, prefix).length + 1}`,
          type: 'payment',
          title: 'ליפסינק: כמה מותר לשוט',
          text: `${shots(items.length)} לליפסינק ב-Higgsfield Intone (${nums(items)}). המחיר לא ידוע מראש: לפני כל שוט נבדק המחיר בהיגספילד, ושוט שעולה יותר ממה שתאשר לא נוצר.`,
          options: [...LIPSYNC_CEILINGS.map((c, k) => ({ id: `c${c}`, label: `עד ${money(c)} לשוט`, primary: k === 1 })), { id: 'skip', label: 'בלי ליפסינק' }, { id: 'pause', label: 'השהה את הטייס' }],
          recommended: `c${LIPSYNC_CEILINGS[1]}`,
          why: 'בלי מחיר ידוע לא מוציאים קרדיט בלי אישור שלך',
          timed: false,
          link,
        },
        {
          ...Object.fromEntries(LIPSYNC_CEILINGS.map((c) => [`c${c}`, [{ do: 'policy.set', patch: { lipsyncCredits: c } } as Action]])),
          skip: [],
          pause: PAUSE,
        },
      );
    }
    // ההרצה האחרונה נחסמה כי Intone עולה יותר ממה שאושר לשוט: המחיר האמיתי ידוע עכשיו — שואלים עליו, לא מנסים שוב באותה תקרה
    const real = s.lipsync.price ?? 0;
    if (real > per + 0.01) {
      const prefix = 'pay:lipsync:real:';
      const up = Math.ceil(real);
      return ask(
        s,
        'lipsync',
        {
          key: `${prefix}${up}:${answers(s, `${prefix}${up}:`).length + 1}`,
          type: 'payment',
          title: 'ליפסינק עולה יותר ממה שאישרת לשוט',
          text: `Intone עולה ${money(real)} לשוט, ואישרת עד ${money(per)}. שוט שעולה יותר ממה שאישרת לא נוצר. נשארו ${shots(target.length)} (${nums(target)}).`,
          options: [
            { id: 'raise', label: `לאשר עד ${money(up)} לשוט`, primary: true },
            { id: 'skip', label: 'בלי ליפסינק' },
            { id: 'pause', label: 'השהה את הטייס' },
          ],
          recommended: 'raise',
          why: 'המחיר האמיתי גבוה מהתקרה לשוט, ובלי אישור שלך לא מוציאים יותר',
          cost: costOf(up * target.length),
          timed: false,
          link,
        },
        { raise: [{ do: 'policy.set', patch: { lipsyncCredits: up } }], skip: [], pause: PAUSE },
      );
    }
    if (per > s.policy.maxJobCredits) {
      const prefix = 'pay:lipsync:job:';
      return ask(
        s,
        'lipsync',
        {
          key: `${prefix}${answers(s, prefix).length + 1}`,
          type: 'payment',
          title: 'שוט ליפסינק מעל התקרה לשוט בודד',
          text: `אישרת עד ${money(per)} לשוט ליפסינק. התקרה לשוט בודד היא ${s.policy.maxJobCredits}.`,
          options: [
            { id: 'pay', label: `לאשר שוטים עד ${money(Math.ceil(per))}`, primary: true },
            { id: 'pause', label: 'השהה את הטייס' },
          ],
          recommended: 'pay',
          why: 'מעל התקרה לשוט בודד תמיד שואלים',
          cost: costOf(per),
          timed: false,
          link,
        },
        { pay: [{ do: 'policy.set', patch: { maxJobCredits: Math.ceil(per) } }], pause: PAUSE },
      );
    }
    const est = Math.round(per * target.length * 100) / 100;
    if (est > s.budget.left + 1e-6)
      return pay(s, 'lipsync', 'cap', {
        title: s.budget.cap > 0 ? 'התקרה לא מספיקה לליפסינק' : 'נדרש אישור לקרדיטים לליפסינק',
        text: `ליפסינק: ${shots(target.length)} (${nums(target)}), עד ${money(per)} לשוט.`,
        credits: est,
        unlimited: false,
        why: 'בלי תקרה מספיקה אני לא מוציא קרדיטים',
      });
    if (s.budget.daily > 0 && s.budget.today + est > s.budget.daily + 1e-6) return wait('lipsync', 'owner', `התקציב היומי (${s.budget.daily} קרדיטים) נוצל. ממשיך מחר`, { retrySec: 1800 });
    const runs = s.actions.filter((a) => a.key.startsWith('lipsync.run:'));
    const ids = target.map((i) => i.shotId);
    const lastTwo = runs.slice(-2);
    if (lastTwo.length === 2 && lastTwo.every((a) => sameSet(list(a.data.missing), ids)) && runs.length >= 2 * (1 + granted(s, 'ops:lipsync.run:')))
      return ops(s, 'lipsync', 'lipsync.run', 'ליפסינק: ההרצה לא ייצרה תוצרים', (s.hf.find((r) => r.stage === 'lipsync')?.error || `שתי הרצות הסתיימו ועוד חסרים שוטים ${nums(target)}.`).slice(0, 260), {
        options: [{ id: 'skip', label: 'להמשיך בלי ליפסינק' }],
        effects: { skip: [] },
        link,
      });
    if (!s.workers.hf) return wait('lipsync', 'worker', 'העובד של היגספילד במחשב לא מחובר, מחכה לו', { worker: 'hf' });
    return go('lipsync', `lipsync.run:${runs.length + 1}`, `ליפסינק ב-Intone: ${pilotNeeded ? 'פיילוט, שוט אחד' : shots(target.length)} (עד ${money(est)})`, {
      do: 'hf',
      stage: 'lipsync',
      scope: pilotNeeded ? 'pilot' : 'all',
      shotIds: ids,
      track: ids,
    });
  }
  if (busyHf || busyQa) return wait('lipsync', 'worker', busyQa ? 'בודק את הליפסינק: שפתיים, צורת פה, זהות' : `ליפסינק בקרדיטים: ${busyHf!.done}/${busyHf!.total}`, { worker: busyQa ? 'agent' : 'hf' });

  // 4. בדיקה: השופט הוא לא מי שייצר
  if (unjudged.length) {
    const prefix = 'lipsync.qa:';
    const runs = s.actions.filter((a) => a.key.startsWith(prefix));
    const ids = unjudged.map((i) => i.shotId);
    if (runs.filter((a) => sameSet(list(a.data.missing), ids)).length >= 2 * (1 + granted(s, 'ops:lipsync.qa:')))
      return ops(s, 'lipsync', 'lipsync.qa', 'בדיקת הליפסינק לא הושלמה', `שוטים ${nums(unjudged)} נשארו בלי בדיקה.`, { link });
    if (!s.workers.agent) return wait('lipsync', 'worker', 'המחשב עם Claude לא מחובר, מחכה לו כדי לבדוק את הליפסינק', { worker: 'agent' });
    return go('lipsync', `${prefix}${runs.length + 1}`, `בודק ליפסינק ב${shots(unjudged.length)}: שפתיים, צורת פה, זהות, בלי סחיפת פנים`, { do: 'agent', kind: 'qa', stage: 'lipsync', shotIds: ids, track: ids }, 'qa');
  }
  if (unsure.length) {
    const key = `lipsync.recheck:${keyHash(...unsure.map((i) => i.mediaId))}`;
    if (!s.actions.some((a) => a.key === key)) {
      if (!s.workers.agent) return wait('lipsync', 'worker', 'המחשב עם Claude לא מחובר, מחכה לו כדי לבדוק את הליפסינק', { worker: 'agent' });
      return go('lipsync', key, `בדיקה חוזרת לליפסינק בשוטים ${nums(unsure)}`, { do: 'agent', kind: 'qa', stage: 'lipsync', shotIds: unsure.map((i) => i.shotId), track: unsure.map((i) => i.shotId) }, 'qa');
    }
  }

  // 5. נגמרו הניסיונות, או לא ודאי פעמיים: הבעלים מחליט
  const stuck = [...spent, ...unsure];
  if (stuck.length) {
    const prefix = `lipsync:stuck:${keyHash(...stuck.map((i) => i.mediaId))}:`;
    return ask(
      s,
      'lipsync',
      {
        key: `${prefix}${answers(s, prefix).length + 1}`,
        type: 'choice',
        title: 'ליפסינק: שוטים שצריכים החלטה שלך',
        text: stuck.map((i) => `שוט ${i.number}: ${i.qaNote || 'הבדיקה לא ודאית'}`).join('\n').slice(0, 500),
        options: [
          { id: 'retry', label: 'עוד ניסיונות', primary: spent.length > 0 },
          { id: 'accept', label: 'לקבל כמו שהם' },
          { id: 'pause', label: 'השהה את הטייס' },
        ],
        recommended: spent.length ? 'retry' : '',
        why: spent.length ? `${s.policy.shotRetries} ניסיונות לא עברו בדיקה` : 'הבדיקה לא הייתה ודאית פעמיים',
        allowNote: true,
        chips: [...REASON_CHIPS],
        timed: false,
        items: stuck.slice(0, 8).map((i) => ({ label: `שוט ${i.number}`, link: `/api/media/${i.mediaId}/file` })),
        link,
      },
      {
        retry: [{ do: 'answer.fix', target: 'lipsync', shots: stuck.map((i) => ({ shotId: i.shotId, number: i.number, mediaId: i.mediaId })) }],
        accept: [{ do: 'media.accept', mediaIds: stuck.map((i) => i.mediaId!).filter(Boolean) }],
        pause: PAUSE,
      },
    );
  }

  // 6. הפיילוט עבר: עוצרים אצלך לפני שאר השוטים (בלי המשך אוטומטי)
  if (missing.length && pilotItem && !pilotOk) {
    const prefix = `lipsync:pilot:${pilotItem.mediaId}:`;
    return ask(
      s,
      'lipsync',
      {
        key: `${prefix}${answers(s, prefix).length + 1}`,
        type: 'choice',
        title: 'פיילוט הליפסינק מוכן',
        text: `שוט ${pilotItem.number} עבר בדיקה (שפתיים, צורת פה, זהות). נשארו ${shots(missing.length)} (${nums(missing)}), עד ${money(s.policy.lipsyncCredits)} לשוט.`,
        options: [
          { id: 'continue', label: 'מאושר, להמשיך לשאר', primary: true },
          { id: 'fix', label: 'לתקן את הפיילוט' },
          { id: 'skip', label: 'בלי ליפסינק לשאר' },
          { id: 'pause', label: 'השהה את הטייס' },
        ],
        recommended: 'continue',
        why: 'לא ממשיכים לכל השוטים לפני שראית שוט אחד',
        allowNote: true,
        chips: [...REASON_CHIPS],
        timed: false,
        items: [{ label: `שוט ${pilotItem.number}`, link: `/api/media/${pilotItem.mediaId}/file` }],
        link,
      },
      {
        continue: [],
        fix: [{ do: 'answer.fix', target: 'lipsync', shots: [{ shotId: pilotItem.shotId, number: pilotItem.number, mediaId: pilotItem.mediaId }] }],
        skip: [],
        pause: PAUSE,
      },
    );
  }
  if (missing.length) return wait('lipsync', 'worker', `ליפסינק: ${shots(missing.length)} בדרך`, { worker: 'hf' });
  if (items.some((i) => i.status === 'generating')) return wait('lipsync', 'job', 'ליפסינק בתהליך');
  if (!items.every(ok2)) return wait('lipsync', 'owner', 'ליפסינק: מחכה להחלטה על השוטים שנשארו');

  // 7. הכל עבר: מאשרים את הטייקים (הסרטון הסופי עדיין אצלך)
  const pending = items.filter((i) => i.status !== 'approved');
  if (pending.length)
    return go('lipsync', `lipsync.approve:${keyHash(...pending.map((i) => i.mediaId))}`, `כל קליפי הליפסינק (${items.length}) עברו בדיקה: ממשיך`, { do: 'media.accept', mediaIds: pending.map((i) => i.mediaId!) });
  return done(`${shots(items.length)} בליפסינק, מאושרים`);
}

/* ---------- 10. מוזיקה וסאונד ---------- */

function soundPrep(s: Snap): Decision | null {
  const a = s.sound;
  if (s.policy.music === 'none') {
    if (a.musicOn) return go('sound', `sound.music-off:${tries(s, 'sound.music-off:') + 1}`, 'סרטון בלי מוזיקה, לפי הבחירה שלך', { do: 'settings.set', patch: { music: false } });
  } else if (!a.musicOn) {
    return go('sound', `sound.music-on:${tries(s, 'sound.music-on:') + 1}`, 'מפעיל מוזיקה לפרויקט', { do: 'settings.set', patch: { music: true } });
  } else if (!a.music && !activeJob(s, 'music.generate') && tries(s, 'sound.music:') === 0) {
    return go('sound', 'sound.music:a1', 'מלחין מוזיקה לפי האפיון', { do: 'music.request' });
  }
  if (s.policy.sfx && tries(s, 'sound.sfx:') === 0) return go('sound', 'sound.sfx:1', 'מכין אפקטים לרגעים שהסטורי בורד דורש', { do: 'sfx.request' });
  return null;
}

function sound(s: Snap): StepOut {
  const a = s.sound;
  const link = page(s, 'production');
  if (a.gate && (!s.voice.needed || s.voice.takes.some((t) => t.approved))) return done('קריינות, מוזיקה וסאונד מאושרים');
  const prep = soundPrep(s);
  if (prep) return prep;
  const job = activeJob(s, 'music.generate', 'sfx.generate');
  if (job) return waitJob('sound', job, job.type === 'sfx.generate' ? 'מכין אפקטי סאונד' : 'מלחין מוזיקה');
  if (a.musicOn && !a.music && !chose(s, 'ops:music:', 'skip')) {
    const n = tries(s, 'sound.music:');
    if (n < 2 + granted(s, 'ops:music:')) return go('sound', `sound.music:a${n + 1}`, 'ניסיון נוסף למוזיקה', { do: 'music.request' }, 'fix');
    return ops(s, 'sound', 'music', 'המוזיקה לא נוצרה', a.musicFailed.slice(0, 240) || 'שני ניסיונות נכשלו.', {
      options: [{ id: 'skip', label: 'תמשיך בלי מוזיקה' }],
      // גם במדיניות: אחרת ההכנה לסאונד מדליקה את המוזיקה שוב בסיבוב הבא
      effects: { skip: [{ do: 'policy.set', patch: { music: 'none' } }, { do: 'settings.set', patch: { music: false } }] },
      link,
      retryLabel: 'נסה שוב או העליתי בעצמי',
    });
  }
  if (a.music?.status === 'generating') return wait('sound', 'job', 'מלחין מוזיקה');
  // קריינות: הטייק שנבחר בתחנה (או הטוב ביותר) נכנס לעריכה. טייק שאף אחד לא אישר נכנס זמנית — שום דבר לא נשלח
  // ולא יוצא קרדיט, והבעלים מאשר אותו עם הסרטון הסופי. אין כאן תחנה שחוסמת את העריכה
  if (s.voice.needed && !s.voice.takes.some((t) => t.approved)) {
    const t = provisionalTake(s);
    if (!t) return wait('sound', 'owner', 'אין טייק קריינות לעריכה');
    if (t.manual || t.qa?.verdict === 'pass') return go('sound', `voice.pick:${t.mediaId}`, `טייק הקריינות ${t.version} נבחר לעריכה`, { do: 'voice.pick', mediaId: t.mediaId });
    return go('sound', `voice.pick:${t.mediaId}`, `טייק הקריינות ${t.version} נכנס לעריכה בלי אישור: תאשר אותו עם הסרטון הסופי`, { do: 'voice.pick', mediaId: t.mediaId, provisional: true });
  }
  return go('sound', `sound.approve:${tries(s, 'sound.approve:') + 1}`, 'הסאונד מוכן: ממשיך לעריכה', { do: 'stage.approve', stage: 'audio' });
}

/* ---------- 11. עריכה ---------- */

function edit(s: Snap): StepOut {
  const e = s.edit;
  if (e.gate) return done('העריכה אושרה');
  const link = page(s, 'production');
  if (e.last && (e.last.status === 'queued' || e.last.status === 'running')) return wait('edit', 'worker', `מנוע העריכה מרנדר${e.last.stage ? `: ${e.last.stage}` : ''}`, { worker: 'edit' });
  const fixTask = s.tasks.find((t) => t.kind === 'edit_fix' && t.active);
  if (fixTask) return wait('edit', 'worker', 'Claude מתקן את העריכה לפי הממצאים', { worker: 'agent' });
  const prefix = `edit.run:${e.sig}:`;
  const base = lastAction(s, prefix);
  // יש רינדור שהושלם מהחומרים הנוכחיים (או תיקון עריכה שנבנה עליו)
  // (אותו EDL שכבר רונדר מוחזר כמו שהוא: הרינדור הקיים הוא התוצאה של הבקשה)
  const ready = e.final && base && (e.final.requestedAt >= base.at || base.data.editId === e.final.editId);
  if (ready) return done('הרינדור מוכן');
  const n = tries(s, prefix);
  if (e.missing.length) {
    const p = `edit:missing:${keyHash(...e.missing)}:`;
    return ask(
      s,
      'edit',
      { key: `${p}${answers(s, p).length + 1}`, type: 'info', title: 'חסר חומר לעריכה', text: e.missing.slice(0, 6).join(' · '), options: [{ id: 'retry', label: 'הוספתי, תמשיך', primary: true }], recommended: 'retry', timed: false, link },
      { retry: [] },
    );
  }
  if (e.fails.length && !chose(s, `edit:lint:${e.sig}:`, 'render')) {
    const p = `edit:lint:${e.sig}:`;
    return ask(
      s,
      'edit',
      {
        key: `${p}${answers(s, p).length + 1}`,
        type: 'choice',
        title: 'תוכנית העריכה לא עומדת בכללים',
        text: e.fails.slice(0, 5).join(' · ').slice(0, 400),
        options: [
          { id: 'render', label: 'לרנדר בכל זאת' },
          { id: 'retry', label: 'תיקנתי, בדוק שוב', primary: true },
        ],
        recommended: 'retry',
        why: 'יש ממצא שפוסל לפי כללי העריכה',
        timed: false,
        link,
      },
      { render: [], retry: [] },
    );
  }
  if (n >= 2 + 2 * granted(s, 'ops:edit:')) return ops(s, 'edit', 'edit', 'הרינדור נכשל', e.last?.error.slice(0, 260) || 'מנוע העריכה לא החזיר סרטון.', { link });
  if (!s.workers.edit) return wait('edit', 'worker', 'מנוע העריכה במחשב לא מחובר, מחכה לו', { worker: 'edit' });
  return go('edit', `${prefix}a${n + 1}`, n ? 'מרנדר שוב' : 'שולח לעריכה: חיתוכים לפי הקריינות, מוזיקה, סאונד, כתוביות וצבע', { do: 'edit.request', sig: e.sig });
}

/* ---------- 12. בדיקה סופית ---------- */

function qa(s: Snap): StepOut {
  const final = s.edit.final;
  if (s.edit.gate) return done('אושר');
  if (!final) return wait('qa', 'worker', 'מחכה לרינדור', { worker: 'edit' });
  const t = s.tasks.find((x) => x.active && (x.kind === 'final_qa' || x.kind === 'edit_fix'));
  if (t) return wait('qa', 'worker', t.kind === 'final_qa' ? 'צופה בסרטון ומאזין לו, פריים אחרי פריים' : 'Claude מתקן את העריכה לפי הממצאים', { worker: 'agent' });
  const prefix = `qa:${final.mediaId}:`;
  const runs = tries(s, prefix);
  const r = s.final.report;
  if (!r || (r.verdict === 'unsure' && runs < 2)) {
    if (runs >= 2 + granted(s, 'ops:qa:')) {
      if (chose(s, 'ops:qa:', 'skip')) return done('בלי בדיקה אוטומטית');
      return ops(s, 'qa', 'qa', 'הבדיקה הסופית לא הושלמה', (s.tasks.find((x) => x.kind === 'final_qa')?.result || 'לא חזר דוח.').slice(0, 260), { options: [{ id: 'skip', label: 'אבדוק בעצמי' }], effects: { skip: [] } });
    }
    if (!s.workers.agent) return wait('qa', 'worker', 'המחשב עם Claude לא מחובר, מחכה לו לבדיקה הסופית', { worker: 'agent' });
    return go('qa', `${prefix}a${runs + 1}`, 'בדיקה סופית: תמונה, קול, כתוביות, קצב וסוף', { do: 'agent', kind: 'final_qa', stage: 'editing', input: { mediaId: final.mediaId, round: runs + 1 } }, 'qa');
  }
  if (r.verdict === 'pass') return done(`עבר${r.score === null ? '' : ` (${Math.round(r.score)})`}`);
  if (r.verdict === 'unsure') return done('לא ודאי, תראה בעצמך');
  const fails = r.issues.filter((i) => i.severity === 'fail');
  const rounds = tries(s, 'qa.fix:');
  if (rounds >= s.policy.finalFixRounds || !fails.length) return done(`נשארו ${fails.length} ממצאים`);
  const key = `qa.fix:${final.mediaId}`;
  // לרינדור הזה כבר נשלח תיקון ולא חזר רינדור חדש: הבעלים רואה את מה שיש עם הממצאים
  if (s.actions.some((a) => a.key === key)) return done(`נשארו ${fails.length} ממצאים (התיקון לא הושלם)`);
  const byShot = fails.filter((i) => i.level === 'shot' && (i.shotId || i.shotNumber));
  if (byShot.length) {
    // לפי מזהה הטייק: בסבב השני גם התמונה וגם הקליפ של השוט נוצרים מחדש (התמונה קודם)
    const items = new Map<string, { mediaId: string; shotId: string; note: string }>();
    const add = (mediaId: string, shotId: string, note: string) => {
      const cur = items.get(mediaId);
      items.set(mediaId, { mediaId, shotId, note: cur ? `${cur.note}\n${note}`.slice(0, 900) : note });
    };
    for (const i of byShot) {
      const it = s.animation.items.find((x) => x.shotId === i.shotId || (!i.shotId && x.number === i.shotNumber));
      if (!it || it.kind === 'manual' || it.manual || !it.mediaId) continue;
      // הקליפ כבר הונפש מחדש על אותו ממצא ולא עזר: הבעיה בתמונה עצמה — תמונה חדשה, ואחריה גם קליפ חדש ממנה
      // (אחרת שלב ההנפשה נשאר מאושר והקליפ הישן נכנס שוב לעריכה)
      const again = s.actions.some((a) => a.key.startsWith('qa.fix:') && list(a.data.shotIds).includes(it.shotId));
      const frame = s.images.items.find((x) => x.shotId === it.shotId);
      const note = `${i.issue}${i.fix ? ` ← ${i.fix}` : ''}`;
      if (again && frame?.mediaId && frame.kind === 'gen' && !frame.manual) add(frame.mediaId, it.shotId, note);
      add(it.mediaId, it.shotId, note);
    }
    const redoShots = new Set([...items.values()].map((x) => x.shotId)).size;
    if (items.size) return go('qa', key, `הבדיקה הסופית פסלה ${shots(redoShots)}: מחזיר ליצירה ועורך מחדש`, { do: 'media.redo', items: [...items.values()] }, 'fix');
  }
  const edits = fails.filter((i) => !i.level || i.level === 'edit');
  if (edits.length) {
    if (!s.workers.agent) return wait('qa', 'worker', 'המחשב עם Claude לא מחובר, מחכה לו לתיקון העריכה', { worker: 'agent' });
    return go('qa', key, `${edits.length} ממצאי עריכה: מתקן ומרנדר שוב`, { do: 'edit.fix', mediaId: final.mediaId, round: rounds + 1, issues: edits }, 'fix');
  }
  return done(`נשארו ${fails.length} ממצאים בקריינות או במוזיקה`);
}

/* ---------- 13. אצל הבעלים ---------- */

function review(s: Snap): StepOut {
  const e = s.edit;
  if (e.gate) return { type: 'done', step: 'review', reason: 'הסרטון אושר' };
  if (!e.final) return wait('review', 'worker', 'מחכה לרינדור', { worker: 'edit' });
  const r = s.final.report;
  const prefix = `final:${e.final.mediaId}:`;
  const fails = (r?.issues ?? []).filter((i) => i.severity === 'fail');
  const passed = r?.verdict === 'pass';
  const retried = answers(s, prefix).some((d) => d.chosen === 'changes');
  const vo = filmTake(s);
  const voLine = vo ? `קריינות בסרטון: טייק ${vo.take.version}${vo.byOwner ? '' : ' (עוד לא אישרת אותה: אישור הסרטון מאשר גם אותה)'}` : '';
  return ask(
    s,
    'review',
    {
      key: `${prefix}${answers(s, prefix).length + 1}`,
      type: 'gate',
      stop: 'final',
      title: passed ? 'הסרטון מוכן' : 'הסרטון מוכן, עם הערות מהבדיקה',
      text: [voLine, passed ? r!.summary : fails.length ? issuesText(fails) : (r?.summary ?? 'הבדיקה האוטומטית לא הושלמה, תראה בעצמך.'), retried ? 'התיקון האחרון לא החזיר רינדור חדש.' : '']
        .filter(Boolean)
        .join('\n')
        .slice(0, 600),
      options: [
        { id: 'approve', label: 'מאושר', primary: passed },
        { id: 'changes', label: 'תקן לפי הערה', primary: !passed },
        { id: 'pause', label: 'השהה את הטייס' },
      ],
      recommended: passed ? 'approve' : fails.length ? 'changes' : '',
      why: passed ? 'עבר את כל הבדיקות הסופיות' : fails.length ? `נשארו ${fails.length} ממצאים אחרי סבבי התיקון` : 'אין בדיקה שעברה',
      allowNote: true,
      chips: [...REASON_CHIPS],
      timed: false,
      critical: true,
      items: [{ label: 'הסרטון', link: `/api/media/${e.final.mediaId}/file` }, ...(vo ? [{ label: `קריינות טייק ${vo.take.version}`, link: `/api/media/${vo.take.mediaId}/file` }] : [])],
      link: page(s, 'production'),
    },
    {
      // אישור הסרטון הוא גם אישור הקריינות שבו (הטייק שנכנס לעריכה בלי אישור)
      approve: [...(vo && !vo.byOwner ? [{ do: 'mark', data: { voiceApproved: vo.take.mediaId } } as Action] : []), { do: 'stage.approve', stage: 'editing' }],
      changes: [{ do: 'answer.fix', target: 'final', mediaId: e.final.mediaId, round: tries(s, 'qa.fix:') + answers(s, 'final:').length + 1, shots: s.animation.items.map((i) => ({ shotId: i.shotId, number: i.number, mediaId: i.mediaId })) }],
      pause: PAUSE,
    },
  );
}

/* ---------- רקע: בזמן שמחכים ---------- */

/** דברים שאפשר להכין בלי לחסום את השלב הנוכחי. פעולה אחת, ורק פעם אחת כל אחת */
function background(s: Snap, d: Decision): Decision | null {
  if (d.type !== 'wait') return null;
  // בדיקת מוכנות של הדפדפן כשעוד יש מי שיפתח אותו, לפני שמגיעים לתמונות בלילה
  const early = ['concept', 'script', 'voice', 'storyboard'].includes(d.step);
  if (early && s.policy.route === 'unlimited' && s.workers.agent && tries(s, 'flight:') === 0) return go(d.step, 'flight:1', 'בודק שהדפדפן, היגספילד והמקום בדיסק מוכנים להפקה', { do: 'agent', kind: 'flight', stage: 'flight' }, 'qa');
  const flight = s.tasks.find((t) => t.kind === 'flight' && t.mine);
  if (early && flight?.outcome === 'blocked' && !s.actions.some((a) => a.key === `flight.alert:${flight.id}`))
    return go(d.step, `flight.alert:${flight.id}`, 'המחשב לא מוכן לשלב התמונות', { do: 'alert', text: `לפני שלב התמונות: ${flight.blockedBy.map((b) => b.detail || b.code).join(' · ')}`.slice(0, 300) }, 'qa');
  // מוזיקה וסאונד מתוכננים כבר בזמן ההנפשה (אחרי שהתמונות אושרו)
  if (d.step === 'animation' && s.images.gate) return soundPrep(s);
  return null;
}

/* ---------- ההחלטה ---------- */

const WALK: Array<[AutopilotStep, (s: Snap) => StepOut]> = [
  ['brief', brief],
  ['concept', concept],
  ['script', script],
  ['voice', voice],
  ['storyboard', storyboard],
  ['look', look],
  ['motion', motion],
  ['images', (s) => mediaStep(s, 'images')],
  ['animation', (s) => mediaStep(s, 'animation')],
  ['lipsync', lipsync],
  ['sound', sound],
  ['edit', edit],
  ['qa', qa],
  ['review', review],
];

export function decide(s: Snap): { decision: Decision; trace: StepTrace[] } {
  const seen = new Map<AutopilotStep, StepTrace>();
  let decision: Decision | null = null;
  for (const [key, fn] of WALK) {
    if (decision) {
      seen.set(key, { key, status: 'todo', detail: '' });
      continue;
    }
    const out = fn(s);
    if (isDecision(out)) {
      decision = out;
      if (out.type === 'done') seen.set(key, { key, status: 'done', detail: out.reason });
      else if (out.type === 'ask') seen.set(key, { key, status: 'waiting', detail: out.question.title });
      else if (out.type === 'wait') seen.set(key, { key, status: out.for === 'job' || out.for === 'worker' ? 'active' : 'waiting', detail: out.reason });
      else if (out.type === 'stop') seen.set(key, { key, status: 'waiting', detail: out.reason });
      else seen.set(key, { key, status: 'active', detail: out.message });
    } else seen.set(key, { key, status: out.status, detail: out.detail });
  }
  const d: Decision = decision ?? { type: 'done', step: 'review', reason: 'הכל אושר' };
  const extra = background(s, d);
  return {
    decision: extra ?? d,
    trace: AUTOPILOT_STEPS.map((k) => seen.get(k) ?? { key: k, status: 'todo', detail: '' }),
  };
}

export const stepLabel = (k: AutopilotStep) => AUTOPILOT_STEP_LABELS[k];
export type { TaskLite };
