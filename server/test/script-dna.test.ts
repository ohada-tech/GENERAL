/**
 * ההכרעה על תסריט: רף מכויל מול מה שבאמת אושר (ולא 85 שהפיל 44 מ-45), כללי DNA עם מזהה והוכחה,
 * תשובה פגומה = לא ודאי, הדוח קשור לטקסט שנשפט, ובדיקה שהערות הבעלים באמת בוצעו אחרי תיקון.
 * ChatGPT ו-Claude מזויפים. Claude לא כותב כאן תסריט: רק שופט ובודק.
 */
import { QA_RUBRIC, type Job, type QaCriterion } from '@apos/shared';
import { describe, expect, it } from 'vitest';
import { json, uid } from '../src/db/db.js';
import { HANDLERS } from '../src/jobs/handlers.js';
import { drain } from '../src/jobs/worker.js';
import type { ScriptDraft } from '../src/providers/types.js';
import { judgeScript } from '../src/services/creative.js';
import { createRule } from '../src/services/dna.js';
import { countQuality, latestQuality } from '../src/services/quality.js';
import { calibrate, ensureScriptQa, requestScriptCalibration, requestScriptQa, saveScriptQuality, scriptQaStatus, scriptVerdict } from '../src/services/script-calibrate.js';
import { getScript } from '../src/db/repo.js';
import { fixCheck } from '../src/services/script-fixcheck.js';
import { META_MIN_QA, metaGet, scriptThreshold } from '../src/services/script-gate.js';
import * as cmd from '../src/workflow/commands.js';
import { FULL_BRIEF, makeCtx } from './helpers.js';

type Ctx = ReturnType<typeof makeCtx>;

const SCENES = [
  'רוב האימונים נגמרים לפני שהם מתחילים, כי אין זמן ואין כוח.',
  'בבוקר, לפני הקפה, את פותחת את האפליקציה ומתחילה אימון קצר בסלון.',
  'כל אימון בנוי בשבילך, לפי מה שעשית אתמול ולפי מה שמתאים לגוף היום.',
  'אחרי חודש את מרגישה את ההבדל בכל מדרגה. נסי שבוע ראשון בחינם.',
];
const content = (title: string, scenes = SCENES) => ({
  title,
  logline: 'אימון קצר שמתאים את עצמו',
  scenes: scenes.map((narration, i) => ({ id: `s${i}`, storyRole: 'other', narration, onScreenText: '', visualAction: 'רגע אחד מהבוקר שלה', estDurationSec: 7.5, notes: '' })),
});

function project(ctx: Ctx, clientName = 'Client', brief: Record<string, unknown> = {}) {
  const p = cmd.createProject(ctx, { name: 'Test', clientName });
  cmd.updateBrief(ctx, p.id, { ...FULL_BRIEF, ...brief });
  return p;
}
let n = 0;
function version(ctx: Ctx, projectId: string, title: string, status = 'draft', scenes = SCENES): string {
  const id = uid();
  n++;
  ctx.db
    .prepare("INSERT INTO script_versions (id, project_id, version, major, minor, source, status, content, created_by, created_at) VALUES (?, ?, ?, ?, 0, 'ai', ?, ?, 'tester', ?)")
    .run(id, projectId, n, n, status, json(content(title, scenes)), new Date(Date.parse('2026-01-01T00:00:00Z') + n * 1000).toISOString());
  return id;
}

/** תשובת שופט עם ציון כולל total (לפי הסרגל) וראיה לכל קריטריון */
function exact(total: number) {
  const keys = Object.keys(QA_RUBRIC) as QaCriterion[];
  const s = Object.fromEntries(keys.map((k) => [k, Math.floor((QA_RUBRIC[k].max * total) / 100)])) as Record<QaCriterion, number>;
  s.idea += total - keys.reduce((a, k) => a + s[k], 0);
  return Object.fromEntries(keys.map((k) => [k, { score: s[k], evidence: 'ציטוט מהתסריט' }]));
}
const answer = (total: number, extra: Record<string, unknown> = {}) => ({
  scores: exact(total),
  detectors: {},
  critical: [],
  unsupportedClaims: [],
  failStage: 'none',
  fixes: [],
  ...extra,
});

/** ChatGPT + Claude מזויפים: script_qa לפי פונקציה, script_fixcheck לפי תור */
function fake(ctx: Ctx, judge: (user: string) => unknown, fixes: unknown[] = []) {
  const calls: Array<{ name: string; system: string; user: string }> = [];
  Object.assign(ctx.fake, {
    text: async () => ({ text: '', model: 'gpt-test' }),
    json: async (name: string, _s: object, system: string, user: string) => {
      calls.push({ name, system, user });
      if (name === 'script_qa') return { data: judge(user), model: 'gpt-test' };
      if (name === 'script_fixcheck') return { data: fixes.shift(), model: 'claude-test' };
      throw new Error(`קריאה לא צפויה: ${name}`);
    },
  });
  return calls;
}

describe('כיול הרף', () => {
  it('הרף נקבע בין מה שאושר למה שחזר לתיקון, ולעולם לא מחוץ ל-60 עד 80', () => {
    const at = '2026-01-01T00:00:00Z';
    const item = (side: 'approved' | 'rejected', total: number) => ({ side, valid: true, total, blockers: 0, rules: [] });
    const c = calibrate([...[66, 70, 72, 74, 76, 78].map((t) => item('approved', t)), ...[60, 62, 64, 65].map((t) => item('rejected', t))], at, 'h');
    expect(c).toMatchObject({ written: true, separates: true, approvedP20: 70, threshold: 67 });
    // השופט מנקד גבוה מדי: הרף לא עולה מעל 80 גם כשכל המאושרים קיבלו 90
    expect(calibrate([90, 91, 92, 93, 95].map((t) => item('approved', t)), at, 'h').threshold).toBe(80);
    // מעט מדי תסריטים מאושרים: לא כותבים רף
    expect(calibrate([80, 82].map((t) => item('approved', t)), at, 'h')).toMatchObject({ written: false, threshold: 72 });
    // השופט לא מבחין בין מאושר לנפסל: הרף רק לא חוסם תסריטים טובים
    const blind = calibrate([...[70, 71, 72, 73, 74].map((t) => item('approved', t)), ...[72, 74, 75].map((t) => item('rejected', t))], at, 'h');
    expect(blind.separates).toBe(false);
    expect(blind.threshold).toBeLessThanOrEqual(71);
  });

  it('משימת כיול: שופטת גרסאות שאושרו מול גרסאות שחזרו, כותבת את הרף, ובהרצה חוזרת לא שופטת שוב', async () => {
    const ctx = makeCtx();
    const p = project(ctx);
    const totals: Record<string, number> = { alpha: 70, bravo: 72, charlie: 74, delta: 76, echo: 78, golf: 60, hotel: 62, india: 64, juliet: 65 };
    for (const t of ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot']) version(ctx, p.id, t, 'internal_approved');
    for (const t of ['golf', 'hotel', 'india', 'juliet']) version(ctx, p.id, t, 'changes_requested');
    version(ctx, p.id, 'kilo', 'draft');
    const calls = fake(ctx, (user) => {
      const key = Object.keys(totals).find((k) => user.includes(`"${k}"`) || user.includes(k));
      // foxtrot: שופט בלי ראיה = תשובה לא תקפה, לא נספרת
      if (!key) return { ...answer(95), scores: { idea: { score: 25, evidence: '' } } };
      return answer(totals[key]);
    });
    requestScriptCalibration(ctx, p.id);
    await drain(ctx);
    expect(calls.filter((c) => c.name === 'script_qa').length).toBe(10);
    const cal = JSON.parse(metaGet(ctx, 'script_calibration')!);
    expect(cal).toMatchObject({ approved: 5, rejected: 4, invalid: 1, written: true, separates: true });
    expect(Number(metaGet(ctx, META_MIN_QA))).toBe(cal.threshold);
    expect(cal.threshold).toBeGreaterThanOrEqual(65);
    expect(cal.threshold).toBeLessThanOrEqual(71);
    expect(scriptThreshold(ctx, p.id)).toEqual({ value: cal.threshold, from: 'calibrated' });

    requestScriptCalibration(ctx, p.id);
    await drain(ctx);
    expect(calls.filter((c) => c.name === 'script_qa').length).toBe(10);
  });
});

describe('ההכרעה על גרסה', () => {
  async function judged(ctx: Ctx, projectId: string, id: string) {
    expect(requestScriptQa(ctx, id).jobId).toBeTruthy();
    await drain(ctx);
    return scriptVerdict(ctx, id);
  }

  it('ציון 76 עובר מול הרף (72) ולא נחסם בגלל 85; 65 נכשל עם הסבר ובקשת תיקון', async () => {
    const ctx = makeCtx();
    const p = project(ctx);
    let total = 76;
    fake(ctx, () => answer(total));
    const a = version(ctx, p.id, 'alpha');
    const v = await judged(ctx, p.id, a);
    expect(v).toMatchObject({ verdict: 'pass', score: 76, threshold: 72, judged: true, rewriteNote: '' });
    expect(v.codeIssues.filter((i) => i.severity === 'fail')).toEqual([]);
    expect(v.report).toMatchObject({ subject: 'script', subjectId: a, verdict: 'pass' });

    total = 65;
    const b = version(ctx, p.id, 'bravo', 'draft', [...SCENES.slice(0, 3), 'אחרי חודש את מרגישה את ההבדל. נסי שבוע ראשון בחינם.']);
    const w = await judged(ctx, p.id, b);
    expect(w.verdict).toBe('fail');
    expect(w.reason).toContain('65');
    expect(w.rewriteNote.length).toBeGreaterThan(10);
    expect(w.report!.issues.some((i) => i.ruleId === 'script.threshold')).toBe(true);
  });

  it('רף שכויל נכנס לתוקף בלי לשפוט שוב', async () => {
    const ctx = makeCtx();
    const p = project(ctx);
    const calls = fake(ctx, () => answer(70));
    const a = version(ctx, p.id, 'alpha');
    expect((await judged(ctx, p.id, a)).verdict).toBe('fail');
    ctx.db.prepare("INSERT INTO meta (key, value) VALUES (?, '68') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(META_MIN_QA);
    expect(scriptVerdict(ctx, a)).toMatchObject({ verdict: 'pass', threshold: 68 });
    expect(calls.length).toBe(1);
  });

  it('תשובה בלי ראיה לכל קריטריון = לא ודאי, גם כשהציון גבוה', async () => {
    const ctx = makeCtx();
    const p = project(ctx);
    fake(ctx, () => ({ ...answer(95), scores: { ...answer(95).scores, hook: { score: 15, evidence: '' } } }));
    const a = version(ctx, p.id, 'alpha');
    const v = await judged(ctx, p.id, a);
    expect(v.verdict).toBe('unsure');
    expect(v.report!.passed).toBe(false);
  });

  it('גרסה שלא נשפטה (או שנערכה אחרי השיפוט) = לא ודאי: דוח ישן לא מאשר טקסט חדש', async () => {
    const ctx = makeCtx();
    const p = project(ctx);
    fake(ctx, () => answer(80));
    const a = version(ctx, p.id, 'alpha');
    expect(scriptVerdict(ctx, a)).toMatchObject({ verdict: 'unsure', judged: false });
    expect((await judged(ctx, p.id, a)).verdict).toBe('pass');
    ctx.db.prepare('UPDATE script_versions SET content = ? WHERE id = ?').run(json(content('alpha', [...SCENES.slice(0, 3), 'נסי שבוע ראשון בחינם, ותרגישי את ההבדל כבר בחודש הראשון.'])), a);
    expect(scriptVerdict(ctx, a)).toMatchObject({ verdict: 'unsure', judged: false });
  });

  it('שמירת הדוח אידמפוטנטית', async () => {
    const ctx = makeCtx();
    const p = project(ctx);
    fake(ctx, () => answer(80));
    const a = version(ctx, p.id, 'alpha');
    await judged(ctx, p.id, a);
    const r1 = saveScriptQuality(ctx, a)!;
    const r2 = saveScriptQuality(ctx, a)!;
    expect(r2.id).toBe(r1.id);
    expect(countQuality(ctx, p.id, 'script', a)).toBe(1);
    // בקשה חוזרת לאותו טקסט לא שופטת שוב
    expect(requestScriptQa(ctx, a)).toMatchObject({ jobId: null, report: { id: r1.id } });
  });

  it('שם המותג בכתיב אחר פוסל גם בציון גבוה, עם מזהה ותיקון', async () => {
    const ctx = makeCtx();
    const p = project(ctx, 'Nordia', { productOrService: 'Nordia, אפליקציית כושר' });
    fake(ctx, () => answer(90));
    const a = version(ctx, p.id, 'alpha', 'draft', [...SCENES.slice(0, 3), 'אחרי חודש עם nordia את מרגישה את ההבדל. נסי שבוע ראשון בחינם.']);
    const v = await judged(ctx, p.id, a);
    expect(v.verdict).toBe('fail');
    const i = v.codeIssues.find((x) => x.ruleId === 'script.brand-spelling')!;
    expect(i).toMatchObject({ severity: 'fail', source: 'code' });
    expect(i.fix).toContain('"Nordia"');
  });

  it('כלל ברזל: הפרה עם ציטוט אמיתי נכנסת לקריטי עם המזהה; ציטוט מומצא לא מפיל', async () => {
    const ctx = makeCtx();
    const p = project(ctx);
    createRule(ctx, { id: 'scr-test.no-excuse-hook', stage: 'script', strength: 'iron', rule: 'לא פותחים בתירוץ של הצופה', check: 'המשפט הראשון לא מתאר למה הצופה לא מצליח', fix: 'לפתוח ברגע של הצלחה' });
    let quote = 'רוב האימונים נגמרים לפני שהם מתחילים';
    const calls = fake(ctx, () => answer(82, { ruleChecks: [{ id: 'scr-test.no-excuse-hook', verdict: 'violated', quote, missing: '', fix: 'לפתוח בבוקר שבו היא כבר מתאמנת' }] }));
    const a = version(ctx, p.id, 'alpha');
    const v = await judged(ctx, p.id, a);
    expect(calls[0].system).toContain('[scr-test.no-excuse-hook]');
    expect(v.verdict).toBe('fail');
    expect(v.critical.some((c) => c.startsWith('[scr-test.no-excuse-hook]'))).toBe(true);
    const issue = v.report!.issues.find((i) => i.ruleId === 'scr-test.no-excuse-hook')!;
    expect(issue.severity).toBe('fail');
    expect(issue.fix).toContain('מתאמנת');

    quote = 'משפט שלא כתוב בשום מקום בתסריט הזה';
    const b = version(ctx, p.id, 'bravo', 'draft', [...SCENES.slice(0, 3), 'אחרי חודש את מרגישה את ההבדל. נסי שבוע ראשון בחינם.']);
    expect((await judged(ctx, p.id, b)).verdict).toBe('pass');
  });

  it('הערת בעלים שלא בוצעה בתיקון פוסלת את הגרסה, גם כשהציון עובר', async () => {
    const ctx = makeCtx();
    const p = project(ctx);
    fake(ctx, () => answer(84));
    const a = version(ctx, p.id, 'alpha');
    const b = version(ctx, p.id, 'bravo', 'draft', [...SCENES.slice(0, 3), 'אחרי חודש את מרגישה את ההבדל. נסי שבוע ראשון בחינם.']);
    requestScriptQa(ctx, b, { notes: ['להחליף "בסלון" ב-"במרפסת"'], baseVersionId: a });
    await drain(ctx);
    const v = scriptVerdict(ctx, b);
    expect(v.verdict).toBe('fail');
    expect(v.critical.some((c) => c.includes('owner-note') && c.includes('במרפסת'))).toBe(true);
  });
});

describe('בדיקת ביצוע הערות', () => {
  const before = content('t');
  const after = content('t', [SCENES[0], SCENES[1].replace('בסלון', 'במרפסת'), ...SCENES.slice(2)]);

  it('טקסט שלא השתנה = לא בוצע; החלפה שאפשר למדוד = בוצע, בלי מודל', async () => {
    const ctx = makeCtx();
    const r1 = await fixCheck(ctx, 'x', ['לקצר את הפתיחה'], before, before);
    expect(r1.items[0]).toMatchObject({ status: 'not_done', by: 'code' });
    const r2 = await fixCheck(ctx, 'x', ['להחליף "בסלון" ב-"במרפסת"'], before, after);
    expect(r2.items[0]).toMatchObject({ status: 'done', by: 'code' });
    expect(r2.allDone).toBe(true);
  });

  it('המודל אומר "בוצע" בלי ציטוט שנמצא בנוסח החדש = לא ברור, ולא ברור אינו בוצע', async () => {
    const ctx = makeCtx();
    fake(ctx, () => null, [{ items: [{ index: 1, status: 'done', newQuote: 'מוזיקה עולה בסוף', removedQuote: '', why: 'נוסף' }], outside: [] }]);
    const r = await fixCheck(ctx, 'x', ['להוסיף תחושה של בוקר רגוע'], before, after);
    expect(r.items[0]).toMatchObject({ status: 'unclear', by: 'llm' });
    expect(r.allDone).toBe(false);
    expect(r.open).toEqual(['להוסיף תחושה של בוקר רגוע']);
  });

  it('ציטוט אמיתי מהנוסח החדש = בוצע', async () => {
    const ctx = makeCtx();
    fake(ctx, () => null, [{ items: [{ index: 1, status: 'done', newQuote: 'אימון קצר במרפסת', removedQuote: '', why: 'עבר למרפסת' }], outside: [] }]);
    const r = await fixCheck(ctx, 'x', ['שהאימון יהיה בחוץ'], before, after);
    expect(r.items[0]).toMatchObject({ status: 'done', by: 'llm' });
  });

  it('אין מודל, או תשובה פגומה: הכול לא ברור', async () => {
    const ctx = makeCtx();
    const r = await fixCheck(ctx, 'x', ['שהאימון יהיה בחוץ'], before, after);
    expect(r.items[0].status).toBe('unclear');
    fake(ctx, () => null, [{ items: 'bad' }, null]);
    const r2 = await fixCheck(ctx, 'x', ['שהאימון יהיה בחוץ'], before, after);
    expect(r2.items[0].status).toBe('unclear');
    expect(r2.allDone).toBe(false);
  });
});

describe('דוח מכויל אחרי כתיבה', () => {
  const persist = (ctx: Ctx, type: 'script.generate' | 'script.revise', projectId: string, run: Record<string, unknown>, payload: Record<string, unknown> = {}) =>
    HANDLERS[type].persist(ctx, { id: uid(), projectId, type, payload } as unknown as Job, run) as { scriptVersionId: string };
  const jobCount = (ctx: Ctx, projectId: string) => (ctx.db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE project_id = ?').get(projectId) as { n: number }).n;

  it('גרסה שנשפטה בכתיבה מקבלת דוח עם הכרעה מכוילת, בלי קריאה נוספת למודל ובלי דוח כפול', async () => {
    const ctx = makeCtx();
    const p = project(ctx);
    let total = 80;
    const calls = fake(ctx, () => answer(total));
    const draft = content('alpha') as unknown as ScriptDraft;
    const qa = await judgeScript(ctx, p.id, draft);
    const judgeCalls = calls.length;
    const jobs = jobCount(ctx, p.id);
    const a = persist(ctx, 'script.generate', p.id, { draft: { data: { ...draft, qa }, provider: 'openai', model: 'gpt-test' }, isDemo: false }).scriptVersionId;
    expect(calls.length).toBe(judgeCalls);
    expect(jobCount(ctx, p.id)).toBe(jobs);
    const rep = latestQuality(ctx, p.id, 'script', a)!;
    expect(rep).toMatchObject({ verdict: 'pass', passed: true });
    expect(rep.rulesChecked.length).toBeGreaterThan(0);
    expect(scriptVerdict(ctx, a)).toMatchObject({ verdict: 'pass', judged: true });
    expect(saveScriptQuality(ctx, a)!.id).toBe(rep.id);
    expect(countQuality(ctx, p.id, 'script', a)).toBe(1);

    // כתיבה מחדש שנשפטה ונכשלה: דוח "לא עובר" על הגרסה החדשה
    total = 60;
    const draftB = content('bravo', [...SCENES].reverse()) as unknown as ScriptDraft;
    const qaB = await judgeScript(ctx, p.id, draftB);
    const b = persist(ctx, 'script.revise', p.id, { draft: { data: { ...draftB, qa: qaB }, provider: 'openai', model: 'gpt-test' }, isDemo: false, baseId: a, feedback: '', targets: [], rewrite: true }, { baseVersionId: a, mode: 'rewrite' }).scriptVersionId;
    expect(latestQuality(ctx, p.id, 'script', b)).toMatchObject({ verdict: 'fail', passed: false });
  });

  it('גרסה שלא נשפטה (שיפור לפי הערה) לא מקבלת דוח ולא שולחת לשיפוט בתשלום: נשארת "לא ידוע"', () => {
    const ctx = makeCtx();
    const p = project(ctx);
    const calls = fake(ctx, () => answer(80));
    const a = version(ctx, p.id, 'alpha');
    const jobs = jobCount(ctx, p.id);
    const draft = content('charlie', [...SCENES].reverse()) as unknown as ScriptDraft;
    const b = persist(ctx, 'script.revise', p.id, { draft: { data: draft, provider: 'openai', model: 'gpt-test' }, isDemo: false, baseId: a, feedback: 'קצר יותר', targets: [], improveBy: 'openai' }, { baseVersionId: a, feedback: 'קצר יותר', improveBy: 'openai' }).scriptVersionId;
    expect(calls.length).toBe(0);
    expect(jobCount(ctx, p.id)).toBe(jobs);
    expect(countQuality(ctx, p.id, 'script', b)).toBe(0);
    expect(scriptVerdict(ctx, b)).toMatchObject({ verdict: 'unsure', judged: false });
  });

  it('בקשת בדיקה לגרסה בודדת רצה כמשימת script.qa', async () => {
    const ctx = makeCtx();
    const p = project(ctx);
    fake(ctx, () => answer(80));
    const a = version(ctx, p.id, 'alpha');
    const { jobId } = requestScriptQa(ctx, a);
    expect((ctx.db.prepare('SELECT type FROM jobs WHERE id = ?').get(jobId) as { type: string }).type).toBe('script.qa');
    await drain(ctx);
    expect(latestQuality(ctx, p.id, 'script', a)).toMatchObject({ verdict: 'pass' });
  });

  it('QA קריאייטיבי לכל גרסה: גרסה שלא נבדקה נשלחת פעם אחת, והדוח המלא נשמר בגרסה', async () => {
    const ctx = makeCtx();
    const p = project(ctx);
    const calls = fake(ctx, () => answer(78));
    const a = version(ctx, p.id, 'alpha');
    expect(scriptQaStatus(ctx, a).state).toBe('none');
    expect(ensureScriptQa(ctx, a).state).toBe('running');
    // בקשה חוזרת בזמן ריצה לא פותחת בדיקה נוספת
    expect(ensureScriptQa(ctx, a).state).toBe('running');
    await drain(ctx);
    expect(calls.filter((c) => c.name === 'script_qa').length).toBe(1);
    expect(scriptQaStatus(ctx, a).state).toBe('done');
    const qa = getScript(ctx.db, a)!.content.qa!;
    expect(qa.total).toBe(78);
    expect(Object.keys(qa.scores).length).toBe(Object.keys(QA_RUBRIC).length);
    // כבר נבדקה: לא שולחים שוב
    expect(ensureScriptQa(ctx, a).state).toBe('done');
    await drain(ctx);
    expect(calls.filter((c) => c.name === 'script_qa').length).toBe(1);
  });

  it('שתי גרסאות: השנייה ממתינה בתור ונשלחת כשהראשונה מסתיימת', async () => {
    const ctx = makeCtx();
    const p = project(ctx);
    fake(ctx, () => answer(78));
    const a = version(ctx, p.id, 'alpha');
    const b = version(ctx, p.id, 'beta', 'draft', [...SCENES].reverse());
    expect(ensureScriptQa(ctx, a)).toMatchObject({ state: 'running' });
    expect(ensureScriptQa(ctx, b)).toMatchObject({ state: 'running', waiting: true });
    await drain(ctx);
    expect(scriptQaStatus(ctx, a).state).toBe('done');
    expect(ensureScriptQa(ctx, b)).toMatchObject({ state: 'running' });
    await drain(ctx);
    expect(scriptQaStatus(ctx, b).state).toBe('done');
  });

  it('דוח מסבבי הכתיבה (עם מספר הסבבים) לא נדרס בבדיקה של הגרסה', async () => {
    const ctx = makeCtx();
    const p = project(ctx);
    fake(ctx, () => answer(78));
    const a = version(ctx, p.id, 'alpha');
    ensureScriptQa(ctx, a);
    await drain(ctx);
    const row = ctx.db.prepare('SELECT content FROM script_versions WHERE id = ?').get(a) as { content: string };
    ctx.db.prepare("UPDATE script_versions SET content = json_set(?, '$.qa.rounds', 3) WHERE id = ?").run(row.content, a);
    expect(ensureScriptQa(ctx, a, { force: true }).state).toBe('done');
    expect(getScript(ctx.db, a)!.content.qa!.rounds).toBe(3);
  });
});
