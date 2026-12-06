/**
 * QA לסטורי בורד: הפגמים שנמצאו בבורדים אמיתיים (שוטים מתחת ל-2 שניות, פרומפטים ריקים, מודלים לא מוכרים,
 * קריינות שלא מכוסה, שוט חוזר, אותה תנועת מצלמה, נשימות ו-LOCK, אורך), ההכרעה של השופט (ציטוט מאומת,
 * תיקון לכל ממצא, תשובה פגומה = לא ודאי), והקשר לטביעת האצבע של הלוח. ספקים מזויפים בלבד.
 */
import { CODE_MOTION_MODEL, type ShotFields } from '@apos/shared';
import { describe, expect, it } from 'vitest';
import { json, uid } from '../src/db/db.js';
import { listJobs, listShots } from '../src/db/repo.js';
import { drain } from '../src/jobs/worker.js';
import { ProviderError } from '../src/providers/types.js';
import { createRule } from '../src/services/dna.js';
import { savePreflight } from '../src/services/preflight.js';
import { latestQuality } from '../src/services/quality.js';
import { requestStoryboardQa, storyboardCodeIssues, storyboardQaState } from '../src/services/storyboard-qa.js';
import { makeCtx, projectWithBrief } from './helpers.js';

type Ctx = ReturnType<typeof makeCtx>;

const SCENES = ['כל בוקר מתחיל באותו מקום עם אותו כיסא ואותה מראה', 'אבל היום משהו אחר התור נקבע לבד בזמן שהוא עובד', 'נסו עכשיו בחינם'];

/** לוח תקין: 5 שוטים מונפשים בתנועות שונות + כרטיס סיום בקוד, 30 שניות כמו באפיון */
const CLEAN: Array<Partial<ShotFields>> = [
  {
    sceneIndex: 0,
    narration: 'כל בוקר מתחיל באותו מקום',
    imagePrompt: 'Medium shot, 35mm lens, a barber unlocks the glass door of a clean modern shop at sunrise, warm low sun from the left, a cyclist passing in the street behind.',
    animationPrompt: 'Slow tracking shot left along the storefront as he pushes the door open.',
  },
  {
    sceneIndex: 0,
    narration: 'עם אותו כיסא ואותה מראה',
    imagePrompt: 'Wide interior, 24mm lens, empty leather barber chair facing a long mirror, chrome tools lined on the counter, soft window light, a second barber sweeping in the back.',
    animationPrompt: 'Camera cranes up from the counter to the mirror reflection of the room.',
  },
  {
    sceneIndex: 1,
    narration: 'אבל היום משהו אחר',
    imagePrompt: 'Close-up, 85mm lens, a phone on the counter lights up with a new booking notification beside a pair of scissors, shallow depth, warm practical lamp.',
    animationPrompt: 'Camera orbits around the phone as the screen lights up.',
  },
  {
    sceneIndex: 1,
    narration: 'התור נקבע לבד בזמן שהוא עובד',
    imagePrompt: 'Medium close shot, 50mm lens, the barber trims a client fade with clippers while the phone on the shelf shows the calendar filling, two clients waiting on a bench.',
    animationPrompt: 'Camera tilts down from the mirror to the clippers moving along the neckline.',
  },
  {
    sceneIndex: 2,
    narration: 'נסו עכשיו בחינם',
    imagePrompt: 'Medium shot, 35mm lens, the barber hands a client a coffee at the counter, the booking screen visible on a tablet, golden evening light, street life through the window.',
    animationPrompt: 'Rack focus from the tablet in the foreground to the client taking the cup.',
  },
  { sceneIndex: 2, narration: '', action: 'End card: solid white, the logo animates in the center, CTA below', imagePrompt: 'End card with logo', imageModel: CODE_MOTION_MODEL, animationModel: CODE_MOTION_MODEL },
];

function setup(ctx: Ctx, shots: Array<Partial<ShotFields>> = CLEAN, scenes = SCENES) {
  const p = projectWithBrief(ctx);
  const t = ctx.now().toISOString();
  const scriptId = uid();
  const content = { title: 'בוקר', logline: 'l', scenes: scenes.map((narration, i) => ({ id: `s${i}`, storyRole: 'other', narration, onScreenText: '', visualAction: '', estDurationSec: 10, notes: '' })) };
  ctx.db
    .prepare("INSERT INTO script_versions (id, project_id, version, major, minor, source, status, content, created_by, created_at) VALUES (?, ?, 1, 1, 0, 'ai', 'client_approved', ?, 'tester', ?)")
    .run(scriptId, p.id, json(content), t);
  const boardId = uid();
  ctx.db.prepare("INSERT INTO storyboards (id, project_id, version, script_version_id, source, status, created_at) VALUES (?, ?, 1, ?, 'ai', 'draft', ?)").run(boardId, p.id, scriptId, t);
  shots.forEach((s, i) =>
    ctx.db
      .prepare("INSERT INTO shots (id, storyboard_id, project_id, number, fields, approval, updated_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)")
      .run(uid(), boardId, p.id, i + 1, json({ durationSec: 5, shotType: 'medium', ...s }), t),
  );
  return { p, boardId, shots: () => listShots(ctx.db, boardId) };
}
const patch = (ctx: Ctx, shotId: string, fields: Partial<ShotFields>) => {
  const row = ctx.db.prepare('SELECT fields FROM shots WHERE id = ?').get(shotId) as { fields: string };
  ctx.db.prepare('UPDATE shots SET fields = ?, updated_at = ? WHERE id = ?').run(json({ ...JSON.parse(row.fields), ...fields }), ctx.now().toISOString(), shotId);
};
const ids = (list: Array<{ ruleId?: string }>) => list.map((i) => i.ruleId);
const fails = <T extends { severity: string }>(list: T[]) => list.filter((i) => i.severity === 'fail');

/** שופט מזויף (ChatGPT ו-Claude באותו אובייקט): מתעד את ההנחיה ומחזיר את התשובה הבאה בתור */
function judge(ctx: Ctx, answers: Array<unknown | ((user: string) => unknown)>) {
  const calls: Array<{ name: string; system: string; user: string }> = [];
  (ctx.fake as unknown as { json: unknown }).json = async (name: string, _schema: object, system: string, user: string) => {
    calls.push({ name, system, user });
    const next = answers.length > 1 ? answers.shift() : answers[0];
    const data = typeof next === 'function' ? (next as (u: string) => unknown)(user) : next;
    if (data instanceof Error) throw data;
    return { data, model: 'judge-test' };
  };
  return calls;
}
const verdict = (score: number, issues: unknown[] = []) => ({
  score,
  summary: 'ההוק חזק. הסוף חלש.',
  criteria: [
    { id: 'sb.hook', score: 9, note: 'פתיחה ספציפית' },
    { id: 'sb.story', score: 5, note: 'להראות את התוצאה לפני הקריאה לפעולה' },
  ],
  issues,
});

describe('בדיקות הקוד של הסטורי בורד', () => {
  it('לוח תקין: בלי ממצאים פוסלים', () => {
    const ctx = makeCtx();
    const { p } = setup(ctx);
    expect(fails(storyboardCodeIssues(ctx, p.id))).toEqual([]);
  });

  it('שוט מתחת ל-2 שניות נפסל, והתיקון אומר מאיזה שוט שכן לקחת זמן', () => {
    const ctx = makeCtx();
    const { p, shots } = setup(ctx);
    const [, b, c] = shots();
    patch(ctx, b.id, { durationSec: 1.5 });
    patch(ctx, c.id, { durationSec: 8.5 });
    const i = storyboardCodeIssues(ctx, p.id).find((x) => x.ruleId === 'sb.min-2s')!;
    expect(i).toMatchObject({ severity: 'fail', shotId: b.id, shotNumber: 2, source: 'code' });
    expect(i.fix).toContain('שוט 3');
    expect(i.issue).toContain('שוט 2');
  });

  it('פרומפט ריק נפסל רק בשוט שנוצר במודל; שוט ידני ושוט מושן בקוד לא נבדקים', () => {
    const ctx = makeCtx();
    const { p, shots } = setup(ctx);
    const s = shots();
    patch(ctx, s[2].id, { imagePrompt: '', animationPrompt: '' });
    patch(ctx, s[3].id, { imagePrompt: '', animationPrompt: '', imageModel: 'ידני / אחר', animationModel: 'ידני / אחר' });
    const list = storyboardCodeIssues(ctx, p.id);
    expect(list.filter((x) => x.ruleId === 'sb.image-prompt').map((x) => x.shotId)).toEqual([s[2].id]);
    expect(list.filter((x) => x.ruleId === 'sb.anim-prompt').map((x) => x.shotId)).toEqual([s[2].id]);
    expect(list.some((x) => x.shotId === s[3].id || x.shotId === s[5].id)).toBe(false);
  });

  it('מודל שלא זוהה נפסל (לא נופל בשקט לברירת המחדל); חומר של לקוח לא נחשב ג׳נרציה; Seedance = אזהרה', () => {
    const ctx = makeCtx();
    const { p, shots } = setup(ctx);
    const s = shots();
    patch(ctx, s[1].id, { animationModel: 'Kling 2.5 Turbo' });
    patch(ctx, s[2].id, { animationModel: 'client footage' });
    patch(ctx, s[3].id, { animationModel: 'Seedance 2.0' });
    const list = storyboardCodeIssues(ctx, p.id);
    expect(list.find((x) => x.ruleId === 'sb.model-unknown')).toMatchObject({ shotId: s[1].id, severity: 'fail' });
    expect(list.some((x) => x.shotId === s[2].id)).toBe(false);
    // ברירת המחדל: מודל של הבעלים מותר (בתוך התקרה של Seedance), אז אין אזהרה
    expect(list.some((x) => x.ruleId === 'sb.owner-model')).toBe(false);
    savePreflight(ctx, p.id, { answers: { 'budget_route_deadline.models': 'ask' } });
    expect(storyboardCodeIssues(ctx, p.id).find((x) => x.ruleId === 'sb.owner-model')).toMatchObject({ shotId: s[3].id, severity: 'warn' });
  });

  it('קריינות שלא מכוסה בשוטים נפסלת עם הציטוט; קריינות שהוחלפה בין שוטים = לא בסדר', () => {
    const ctx = makeCtx();
    const { p, shots } = setup(ctx);
    const s = shots();
    patch(ctx, s[3].id, { narration: '' });
    const missing = storyboardCodeIssues(ctx, p.id).find((x) => x.ruleId === 'sb.narration-missing')!;
    expect(missing).toMatchObject({ severity: 'fail', shotId: null });
    expect(missing.issue).toContain('התור נקבע לבד');

    const ctx2 = makeCtx();
    const b = setup(ctx2);
    const t = b.shots();
    patch(ctx2, t[0].id, { narration: 'עם אותו כיסא ואותה מראה' });
    patch(ctx2, t[1].id, { narration: 'כל בוקר מתחיל באותו מקום' });
    const order = storyboardCodeIssues(ctx2, b.p.id).filter((x) => x.ruleId === 'sb.narration-order');
    expect(order.length).toBe(1);
    expect([t[0].id, t[1].id]).toContain(order[0].shotId);
  });

  it('שוט חוזר נפסל: אותו פרומפט, וגם קרופ או זום של שוט אחר', () => {
    const ctx = makeCtx();
    const { p, shots } = setup(ctx);
    const s = shots();
    patch(ctx, s[2].id, { imagePrompt: s[1].imagePrompt });
    patch(ctx, s[3].id, { imagePrompt: 'Crop of shot 1, zoom on the hands holding the key in the lock of the glass door at sunrise light.' });
    const list = storyboardCodeIssues(ctx, p.id);
    expect(list.find((x) => x.ruleId === 'sb.duplicate')).toMatchObject({ shotId: s[2].id, severity: 'fail' });
    expect(list.find((x) => x.ruleId === 'sb.reuse')).toMatchObject({ shotId: s[3].id, severity: 'fail' });
  });

  it('מצלמה: התקרבות פעמיים נפסלת, אותה תנועה בשני שוטים צמודים נפסלת, והתיקון מציע תנועה אחרת', () => {
    const ctx = makeCtx();
    const { p, shots } = setup(ctx);
    const s = shots();
    patch(ctx, s[0].id, { animationPrompt: 'Slow push-in on the door handle as he turns the key.' });
    patch(ctx, s[3].id, { animationPrompt: 'Push-in toward the clippers moving along the neckline.' });
    patch(ctx, s[2].id, { animationPrompt: 'Camera cranes up from the phone to the barber at the chair.' });
    const list = storyboardCodeIssues(ctx, p.id);
    expect(list.find((x) => x.ruleId === 'sb.push-in')).toMatchObject({ shotId: s[3].id, severity: 'fail' });
    const repeat = list.find((x) => x.ruleId === 'sb.move-repeat')!;
    expect(repeat).toMatchObject({ shotId: s[2].id, severity: 'fail' });
    expect(repeat.fix).not.toContain('קריין');
  });

  it('LOCK ונשימות בפרומפט ההנפשה נפסלים; "בלי רעידות" לא נחשב בקשה לרעידה', () => {
    const ctx = makeCtx();
    const { p, shots } = setup(ctx);
    const s = shots();
    patch(ctx, s[0].id, { animationPrompt: 'LOCK camera. He exhales and turns the key in the door.' });
    patch(ctx, s[1].id, { animationPrompt: 'Camera cranes up from the counter to the mirror. No handheld, no camera shake.' });
    const list = storyboardCodeIssues(ctx, p.id);
    expect(list.filter((x) => x.shotId === s[0].id).map((x) => x.ruleId)).toEqual(expect.arrayContaining(['sb.lock', 'sb.breath']));
    expect(list.some((x) => x.ruleId === 'sb.shake')).toBe(false);
  });

  it('אורך: 30% מעל האפיון נפסל, ולוח קצר מהקריינות המאושרת נפסל', () => {
    const ctx = makeCtx();
    const { p, shots } = setup(ctx);
    for (const s of shots()) patch(ctx, s.id, { durationSec: 6.5 });
    expect(storyboardCodeIssues(ctx, p.id).find((x) => x.ruleId === 'sb.total')).toMatchObject({ severity: 'fail', shotId: null });

    const ctx2 = makeCtx();
    const b = setup(ctx2);
    const t = ctx2.now().toISOString();
    ctx2.db.prepare("INSERT INTO media (id, project_id, kind, version, status, duration_sec, created_at, updated_at) VALUES (?, ?, 'voiceover', 1, 'approved', 33, ?, ?)").run(uid(), b.p.id, t, t);
    expect(storyboardCodeIssues(ctx2, b.p.id).find((x) => x.ruleId === 'sb.voice-fit')).toMatchObject({ severity: 'fail' });
  });

  it('כרטיס סיום באמצע הסרט נפסל', () => {
    const ctx = makeCtx();
    const { p } = setup(ctx, [CLEAN[0], CLEAN[5], ...CLEAN.slice(1, 5)]);
    expect(storyboardCodeIssues(ctx, p.id).find((x) => x.ruleId === 'sb.end-card')).toMatchObject({ severity: 'fail', shotNumber: 2 });
  });

  it('כל ממצא של קוד מגיע עם משפט תיקון בעברית', () => {
    const ctx = makeCtx();
    const { p, shots } = setup(ctx);
    const s = shots();
    patch(ctx, s[0].id, { durationSec: 1, imagePrompt: '', animationPrompt: 'LOCK. She sighs.' });
    patch(ctx, s[2].id, { imagePrompt: s[1].imagePrompt, animationModel: 'Kling 2.5 Turbo' });
    const list = storyboardCodeIssues(ctx, p.id);
    expect(list.length).toBeGreaterThan(4);
    for (const i of list) expect(i.fix).toMatch(/[א-ת]{3}/);
  });
});

describe('הבדיקה המלאה (משימה + שופט)', () => {
  it('בלי שופט: דוח קוד בלבד שאומר את זה, ולא ודאי כשהקוד לא מצא כשל (לעולם לא עובר לבד)', async () => {
    const ctx = makeCtx();
    const { p, boardId } = setup(ctx);
    const r = requestStoryboardQa(ctx, p.id);
    expect(r.jobId).toBeTruthy();
    expect(requestStoryboardQa(ctx, p.id).jobId).toBe(r.jobId);
    await drain(ctx);
    const rep = latestQuality(ctx, p.id, 'storyboard', boardId)!;
    expect(rep.verdict).toBe('unsure');
    expect(rep.passed).toBe(false);
    expect(rep.summary).toContain('בדיקת קוד בלבד');
    expect(rep.artifact).toBe(storyboardQaState(ctx, p.id)!.artifact);
    expect(rep.rulesChecked).toContain('sb.min-2s');
  });

  it('בלי שופט ועם כשל בקוד: נפסל, והממצא משויך לשוט', async () => {
    const ctx = makeCtx();
    const { p, boardId, shots } = setup(ctx);
    patch(ctx, shots()[1].id, { durationSec: 1 });
    requestStoryboardQa(ctx, p.id);
    await drain(ctx);
    const rep = latestQuality(ctx, p.id, 'storyboard', boardId)!;
    expect(rep.verdict).toBe('fail');
    expect(rep.issues[0]).toMatchObject({ ruleId: 'sb.min-2s', shotId: shots()[1].id });
  });

  it('השופט עובר: דוח עובר קשור ללוח; בקשה חוזרת מחזירה אותו בלי לבדוק שוב; שינוי בשוט מבטל אותו', async () => {
    const ctx = makeCtx();
    const calls = judge(ctx, [verdict(86)]);
    const { p, shots } = setup(ctx);
    requestStoryboardQa(ctx, p.id);
    await drain(ctx);
    const st = storyboardQaState(ctx, p.id)!;
    expect(st.report).toMatchObject({ verdict: 'pass', passed: true, score: 86 });
    expect(calls.length).toBe(1);
    expect(calls[0].name).toBe('storyboard_qa');
    expect(requestStoryboardQa(ctx, p.id)).toMatchObject({ jobId: null, report: { id: st.report!.id } });
    patch(ctx, shots()[0].id, { cameraAngle: 'low angle' });
    const after = storyboardQaState(ctx, p.id)!;
    expect(after.artifact).not.toBe(st.artifact);
    expect(after.report).toBeNull();
    expect(requestStoryboardQa(ctx, p.id).jobId).toBeTruthy();
  });

  it('ממצא של השופט: מזהה השוט, כלל ותיקון; ציטוט שלא קיים בשוט לא פוסל; כלל לא מוכר = sb.judge', async () => {
    const ctx = makeCtx();
    const { p, boardId, shots } = setup(ctx);
    const s = shots();
    judge(ctx, [
      verdict(84, [
        { shot: 2, severity: 'fail', ruleId: 'sb.illustrate', issue: 'השוט לא מראה את הכיסא', quote: 'עם אותו כיסא ואותה מראה', fix: 'להראות קלוז אפ על הכיסא הריק מול המראה' },
        { shot: 3, severity: 'fail', ruleId: 'made-up-rule', issue: 'ידיים מעוותות', quote: 'a woman juggling three oranges', fix: '' },
        { shot: 99, severity: 'warn', ruleId: 'sb.story', issue: 'הסוף לא נוחת על המוצר', quote: '', fix: 'לסיים על המסך עם התור שנקבע' },
      ]),
    ]);
    requestStoryboardQa(ctx, p.id);
    await drain(ctx);
    const rep = latestQuality(ctx, p.id, 'storyboard', boardId)!;
    expect(rep.verdict).toBe('fail');
    const a = rep.issues.find((i) => i.ruleId === 'sb.illustrate')!;
    expect(a).toMatchObject({ shotId: s[1].id, shotNumber: 2, severity: 'fail', source: 'llm' });
    expect(a.fix).toContain('קלוז');
    const b = rep.issues.find((i) => i.shotId === s[2].id)!;
    expect(b).toMatchObject({ ruleId: 'sb.judge', severity: 'warn' });
    expect(b.fix.length).toBeGreaterThan(8);
    expect(rep.issues.find((i) => i.ruleId === 'sb.story')).toMatchObject({ shotId: null, severity: 'warn' });
    expect(fails(rep.issues).length).toBe(1);
  });

  it('ציון מתחת לרף בלי ממצא פוסל: נפסל עם ממצא כללי שאומר מה לחזק', async () => {
    const ctx = makeCtx();
    const { p, boardId } = setup(ctx);
    judge(ctx, [verdict(71)]);
    requestStoryboardQa(ctx, p.id);
    await drain(ctx);
    const rep = latestQuality(ctx, p.id, 'storyboard', boardId)!;
    expect(rep.verdict).toBe('fail');
    const low = rep.issues.find((i) => i.ruleId === 'sb.score')!;
    expect(low).toMatchObject({ severity: 'fail', shotId: null });
    expect(low.fix).toContain('להראות את התוצאה');
  });

  it('תשובה פגומה של השופט = לא ודאי, ובקשה חוזרת בודקת שוב', async () => {
    const ctx = makeCtx();
    const { p, boardId } = setup(ctx);
    judge(ctx, [{ score: 'high', issues: 'none' }]);
    requestStoryboardQa(ctx, p.id);
    await drain(ctx);
    const rep = latestQuality(ctx, p.id, 'storyboard', boardId)!;
    expect(rep.verdict).toBe('unsure');
    expect(rep.summary).toContain('לא שלמה');
    expect(requestStoryboardQa(ctx, p.id).jobId).toBeTruthy();
  });

  it('תקלה זמנית אצל השופט: המשימה נכשלת לניסיון חוזר ולא נשמר דוח מטעה', async () => {
    const ctx = makeCtx();
    const { p, boardId } = setup(ctx);
    judge(ctx, [new ProviderError('הגשר לא זמין', true, 'bridge_offline')]);
    requestStoryboardQa(ctx, p.id);
    await drain(ctx);
    expect(latestQuality(ctx, p.id, 'storyboard', boardId)).toBeNull();
    expect(listJobs(ctx.db, p.id).find((j) => j.type === 'storyboard.qa')!.status).not.toBe('succeeded');
  });

  it('הלוח השתנה בזמן הבדיקה: הדוח לא נשמר', async () => {
    const ctx = makeCtx();
    const { p, boardId, shots } = setup(ctx);
    judge(ctx, [
      () => {
        patch(ctx, shots()[0].id, { lens: '24mm' });
        return verdict(90);
      },
    ]);
    requestStoryboardQa(ctx, p.id);
    await drain(ctx);
    expect(latestQuality(ctx, p.id, 'storyboard', boardId)).toBeNull();
  });

  it('ההנחיה לשופט כוללת את כללי ה-DNA עם המזהה, כלל ברזל של עריכה, והפרה שלו נשמרת עם המזהה', async () => {
    const ctx = makeCtx();
    createRule(ctx, { id: 'sb-test.faces', stage: 'storyboard', strength: 'iron', rule: 'פנים רחוקות לפחות 150 פיקסל', check: 'בשוט רחב הפנים גדולות', fix: 'לקרב לשוט בינוני' });
    createRule(ctx, { id: 'edit-test.min2', stage: 'edit', strength: 'iron', rule: 'מינימום 2 שניות לכל שוט' });
    const { p, boardId } = setup(ctx);
    const calls = judge(ctx, [verdict(88, [{ shot: 4, severity: 'fail', ruleId: '[sb-test.faces]', issue: 'פנים קטנות בשוט רחב', quote: 'two clients waiting on a bench', fix: '' }])]);
    requestStoryboardQa(ctx, p.id);
    await drain(ctx);
    expect(calls[0].system).toContain('[sb-test.faces]');
    expect(calls[0].system).toContain('[edit-test.min2]');
    expect(calls[0].user).toContain('התור נקבע לבד');
    const rep = latestQuality(ctx, p.id, 'storyboard', boardId)!;
    const i = rep.issues.find((x) => x.ruleId === 'sb-test.faces')!;
    expect(i.severity).toBe('fail');
    expect(i.fix).toBe('לקרב לשוט בינוני');
    expect(rep.rulesChecked).toEqual(expect.arrayContaining(['sb-test.faces', 'edit-test.min2', 'sb.hook']));
  });

  it('אין סטורי בורד: אין משימה ואין דוח', () => {
    const ctx = makeCtx();
    const p = projectWithBrief(ctx);
    expect(requestStoryboardQa(ctx, p.id)).toEqual({ jobId: null, report: null });
    expect(storyboardCodeIssues(ctx, p.id)).toEqual([]);
    expect(storyboardQaState(ctx, p.id)).toBeNull();
  });

  it('מכסת בדיקות לאותו תוכן: אחרי 4 בדיקות לא ודאיות לא נפתחת עוד אחת', async () => {
    const ctx = makeCtx();
    const { p } = setup(ctx);
    for (let k = 0; k < 4; k++) {
      expect(requestStoryboardQa(ctx, p.id).jobId).toBeTruthy();
      await drain(ctx);
    }
    expect(requestStoryboardQa(ctx, p.id)).toMatchObject({ jobId: null, report: { verdict: 'unsure' } });
    expect(listJobs(ctx.db, p.id).filter((j) => j.type === 'storyboard.qa').length).toBe(4);
  });
});
