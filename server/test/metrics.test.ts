import type { AutonomyMetrics, AutonomyWhoCount } from '@apos/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { AUTOPILOT_ACTOR } from '../src/context.js';
import { json, uid } from '../src/db/db.js';
import { autonomyMetrics } from '../src/services/metrics.js';
import * as cmd from '../src/workflow/commands.js';
import { makeCtx, type TestCtx } from './helpers.js';

/** "עכשיו" של הבדיקות: שלישי בצהריים, שעון חורף בישראל (UTC+2) */
const NOW = Date.parse('2026-03-10T10:00:00.000Z');
const OWNER = 'tester';
let ctx: TestCtx;
/** דקות לפני "עכשיו" ← זמן */
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const sec = (iso: string, s: number) => new Date(Date.parse(iso) + s * 1000).toISOString();

function project(name = 'סרטון בדיקה', briefDoneMin: number | null = 10_000) {
  const p = cmd.createProject(ctx, { name, clientName: `לקוח ${name}` });
  if (briefDoneMin !== null) ctx.db.prepare('UPDATE projects SET brief_completed_at = ? WHERE id = ?').run(ago(briefDoneMin), p.id);
  return p.id;
}
function ev(pid: string | null, type: string, actor: string, at: string, payload: Record<string, unknown> = {}, message = '') {
  ctx.db.prepare('INSERT INTO events (id, project_id, type, actor, message, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(uid(), pid, type, actor, message, json(payload), at);
}
function logRow(pid: string | null, actor: 'owner' | 'operator', method: string, route: string, at: string, ref = '') {
  ctx.db.prepare('INSERT INTO action_log (id, at, actor, method, route, project_id, ref, status) VALUES (?, ?, ?, ?, ?, ?, ?, 200)').run(uid(), at, actor, method, route, pid, ref);
}
function attention(pid: string | null, at: string, readAt: string | null) {
  ctx.db
    .prepare("INSERT INTO notifications (id, project_id, kind, title, body, link, dedupe_key, read_at, created_at) VALUES (?, ?, 'approval_needed', 'מחכה לך', 'x', '/', ?, ?, ?)")
    .run(uid(), pid, `attention:${uid()}`, readAt, at);
}
function run(pid: string, at = ago(5000)) {
  const id = uid();
  ctx.db.prepare("INSERT INTO autopilot_runs (id, project_id, status, step, policy, started_at, updated_at) VALUES (?, ?, 'running', 'script', '{}', ?, ?)").run(id, pid, at, at);
  return id;
}
function decision(
  runId: string,
  pid: string,
  o: { key?: string; gate?: string; recommended?: string; chosen?: string; by?: string; agreed?: number | null; critical?: number; asked: string; answered?: string | null; note?: string },
) {
  ctx.db
    .prepare(
      `INSERT INTO autopilot_decisions (id, run_id, project_id, key, gate, type, recommended, chosen, by_whom, note, agreed, critical, asked_at, answered_at)
       VALUES (?, ?, ?, ?, ?, 'gate', ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(uid(), runId, pid, o.key ?? uid(), o.gate ?? 'script', o.recommended ?? 'approve', o.chosen ?? '', o.by ?? '', o.note ?? '', o.agreed ?? null, o.critical ?? 0, o.asked, o.answered ?? null);
}
/** לוח מאושר עם שוטים, בלי לעבור דרך הספקים */
function board(pid: string, n: number) {
  const sv = uid();
  const sb = uid();
  ctx.db.prepare("INSERT INTO script_versions (id, project_id, version, source, content, created_by, created_at) VALUES (?, ?, 1, 'manual', '{}', ?, ?)").run(sv, pid, OWNER, ago(9000));
  ctx.db.prepare("INSERT INTO storyboards (id, project_id, version, script_version_id, source, status, created_at, approved_at) VALUES (?, ?, 1, ?, 'ai', 'approved', ?, ?)").run(sb, pid, sv, ago(8000), ago(100));
  return Array.from({ length: n }, (_, i) => {
    const id = uid();
    ctx.db.prepare("INSERT INTO shots (id, storyboard_id, project_id, number, fields, approval, updated_at) VALUES (?, ?, ?, ?, '{}', 'approved', ?)").run(id, sb, pid, i + 1, ago(100));
    return id;
  });
}
function take(pid: string, shotId: string | null, kind: string, version: number, status: string, createdAt: string, updatedAt = createdAt) {
  const id = uid();
  ctx.db
    .prepare("INSERT INTO media (id, project_id, shot_id, kind, version, status, params, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, '{}', ?, ?)")
    .run(id, pid, shotId, kind, version, status, createdAt, updatedAt);
  return id;
}
function approval(pid: string, type: string, subject: string, kind: string, decisionV: string, by: string, note: string, at: string) {
  ctx.db
    .prepare('INSERT INTO approvals (id, project_id, subject_type, subject_id, kind, decision, by, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(uid(), pid, type, subject, kind, decisionV, by, note, at);
}
function feedback(pid: string | null, text: string, at: string, kind = 'revision', area = 'script') {
  const id = uid();
  ctx.db.prepare('INSERT INTO feedback (id, project_id, area, kind, text, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, pid, area, kind, text, at);
  return id;
}
const kindCount = (m: ReturnType<typeof autonomyMetrics>, kind: string) => m.byKind.find((k) => k.kind === kind)?.count ?? 0;
const area = (m: ReturnType<typeof autonomyMetrics>, a: string) => m.firstPass.find((x) => x.area === a)!;

beforeEach(() => {
  ctx = makeCtx();
  ctx.clock.t = NOW - 20_000 * 60_000;
});
const atNow = () => {
  ctx.clock.t = NOW;
};

describe('autonomyMetrics — נתונים ריקים', () => {
  it('פרויקט בלי שום פעולה: אפסים ו-null, לא ניחושים', () => {
    const pid = project();
    atNow();
    const m = autonomyMetrics(ctx, pid);
    expect(m).toMatchObject({ interventions: 0, corrections: 0, clientCorrections: 0, selfFixes: 0, leadHours: null, workHours: 0, credits: 0, usd: 0 });
    expect(m).toMatchObject({ qualityScore: null, autopilot: null, stops: 0, blockedHours: 0, nightStops: 0, repeatCorrections: 0, gates: [] });
    expect(m.firstPass.map((a) => [a.area, a.total, a.firstPass])).toEqual([
      ['script', 0, 0],
      ['storyboard', 0, 0],
      ['image', 0, 0],
      ['motion', 0, 0],
      ['voice', 0, 0],
      ['edit', 0, 0],
    ]);
    expect(m.trend).toHaveLength(12);
    expect(m.by.interventions).toEqual({ owner: 0, operator: 0, unknown: 0 });
  });

  it('החלוקה לפי מי פעל עוברת גם דרך הטיפוס המשותף (מה שהממשק קורא)', () => {
    const pid = project();
    atNow();
    const shared: AutonomyMetrics = autonomyMetrics(ctx, pid);
    const who: AutonomyWhoCount | undefined = shared.by?.corrections;
    expect(who).toEqual({ owner: 0, operator: 0, unknown: 0 });
  });

  it('פרויקט שלא קיים = שגיאה, לא אפסים', () => {
    expect(() => autonomyMetrics(ctx, 'nope')).toThrow();
  });

  it('סטודיו ריק עובד', () => {
    atNow();
    const m = autonomyMetrics(ctx);
    expect(m.interventions).toBe(0);
    expect(m.trend.map((w) => w.week)).toHaveLength(12);
    // השבוע האחרון מתחיל ביום ראשון בישראל
    expect(m.trend.at(-1)!.week).toBe('2026-03-08');
  });
});

describe('autonomyMetrics — מי פעל, פעם אחת', () => {
  it('מאז שיש יומן: אוהד וסשן בנפרד, הטייס לא נספר, לחיצה כפולה ואירוע מקביל לא נספרים פעמיים', () => {
    const pid = project();
    const shot = board(pid, 1)[0];
    const t1 = ago(600);
    // הבקשה של אוהד + האירוע שהפקודה רשמה בשמו
    logRow(pid, 'owner', 'POST', '/api/shots/:sid/approve', t1, shot);
    ev(pid, 'shot.approved', OWNER, sec(t1, -0.2), { shotId: shot });
    // לחיצה כפולה
    logRow(pid, 'owner', 'POST', '/api/shots/:sid/approve', sec(t1, 1), shot);
    // סשן עם מפתח מפעיל ביקש תיקון — באירוע זה נראה כמו אוהד
    const m1 = take(pid, shot, 'frame', 1, 'ready', ago(700));
    logRow(pid, 'operator', 'POST', '/api/media/:mid/fix', ago(500), m1);
    ev(pid, 'media.redo_requested', OWNER, sec(ago(500), -0.2), { mediaId: m1, shotId: shot, kind: 'frame', feedback: 'הידיים לא טבעיות' });
    // הטייס אישר משהו — לא התערבות
    ev(pid, 'shot.approved', AUTOPILOT_ACTOR, ago(400), { shotId: shot });
    // תשובה לטייס: נספרת מטבלת ההחלטות, לא מהבקשה
    const r = run(pid);
    decision(r, pid, { asked: ago(320), answered: ago(300), chosen: 'approve', by: 'owner', agreed: 1 });
    logRow(pid, 'owner', 'POST', '/api/projects/:id/autopilot/answer', ago(300));
    // בדיקה ותצוגה מקדימה — לא התערבות
    logRow(pid, 'owner', 'POST', '/api/projects/:id/edit/lint', ago(200));
    atNow();
    const m = autonomyMetrics(ctx, pid);
    expect(m.interventions).toBe(3);
    expect(kindCount(m, 'approve')).toBe(1);
    expect(kindCount(m, 'fix')).toBe(1);
    expect(kindCount(m, 'answer')).toBe(1);
    expect(m.by.interventions).toEqual({ owner: 2, operator: 1, unknown: 0 });
    // ההערה של הסשן היא תיקון אחד, של הסשן
    expect(m.corrections).toBe(1);
    expect(m.by.corrections).toEqual({ owner: 0, operator: 1, unknown: 0 });
  });

  it('לפני שהיה יומן: מהאירועים בשם הבעלים — אישור של כמה שוטים בלחיצה אחת נספר פעם אחת, אפיון לפני שהושלם לא נספר', () => {
    const pid = project('ישן', 5000);
    ev(pid, 'brief.updated', OWNER, ago(6000));
    for (let i = 0; i < 4; i++) ev(pid, 'shot.approved', OWNER, sec(ago(3000), i * 0.3), { shotId: `s${i}` });
    ev(pid, 'brief.updated', OWNER, ago(2000));
    ev(pid, 'script.changes_requested', OWNER, ago(1000), { scriptVersionId: 'v1' });
    // סשן שרשם בשם אחר, ופעולות של מכונה
    ev(pid, 'shot.approved', 'Claude', ago(900), { shotId: 's9' });
    ev(pid, 'stage.approved', AUTOPILOT_ACTOR, ago(800));
    atNow();
    const m = autonomyMetrics(ctx, pid);
    expect(m.byKind.map((k) => [k.kind, k.count]).sort()).toEqual([
      ['approve', 1],
      ['brief', 1],
      ['fix', 1],
    ]);
    expect(m.by.interventions).toEqual({ owner: 0, operator: 0, unknown: 3 });
  });

  it('העלאות של עובד מקומי (משימת Claude) עם מפתח המפעיל הן לא התערבות; אישור של סשן באותו זמן כן', () => {
    const pid = project();
    const shot = board(pid, 1)[0];
    ctx.db
      .prepare("INSERT INTO agent_tasks (id, project_id, kind, stage, scope, title, prompt, status, requested_at, started_at, finished_at) VALUES (?, ?, 'hf_unlimited', 'images', 'all', 't', 'p', 'done', ?, ?, ?)")
      .run(uid(), pid, ago(400), ago(390), ago(300));
    logRow(pid, 'operator', 'POST', '/api/projects/:id/media/from-url', ago(350));
    logRow(pid, 'operator', 'POST', '/api/projects/:id/assets', ago(340));
    logRow(pid, 'operator', 'PATCH', '/api/shots/:sid', sec(ago(340), 3), shot);
    logRow(pid, 'operator', 'POST', '/api/shots/:sid/approve', ago(330), shot);
    // העלאה של סשן אחרי שהמשימה נגמרה
    logRow(pid, 'operator', 'POST', '/api/projects/:id/media/upload', ago(100));
    atNow();
    const m = autonomyMetrics(ctx, pid);
    expect(m.byKind.map((k) => [k.kind, k.count]).sort()).toEqual([
      ['approve', 1],
      ['upload', 1],
    ]);
  });

  it('ברגע שהיומן התחיל, אירועים בשם הבעלים כבר לא נספרים (רק הבקשה)', () => {
    const pid = project();
    ev(pid, 'script.changes_requested', OWNER, ago(3000), { scriptVersionId: 'v1' });
    logRow(pid, 'owner', 'POST', '/api/scripts/:vid/request-changes', ago(1000), 'v2');
    ev(pid, 'script.changes_requested', OWNER, sec(ago(1000), -0.1), { scriptVersionId: 'v2' });
    atNow();
    const m = autonomyMetrics(ctx, pid);
    expect(m.interventions).toBe(2);
    expect(m.by.interventions).toEqual({ owner: 1, operator: 0, unknown: 1 });
  });
});

describe('autonomyMetrics — הערות ותיקונים', () => {
  it('אותה הערה שנשמרה באישור, באירוע ובלמידה נספרת פעם אחת; הלקוח לחוד', () => {
    const pid = project();
    approval(pid, 'script_version', 'v1', 'internal', 'changes_requested', OWNER, 'ההוק חלש מדי', ago(900));
    feedback(pid, 'ההוק  חלש מדי', sec(ago(900), 1));
    approval(pid, 'script_version', 'v1', 'client', 'changes_requested', 'הלקוח', 'לקצר את הסוף', ago(800));
    ctx.db
      .prepare("INSERT INTO revision_rounds (id, project_id, number, items, source, opened_at) VALUES (?, ?, 1, ?, 'וואטסאפ', ?)")
      .run(uid(), pid, json([{ text: 'לקצר את הסוף' }, { text: 'להחליף מוזיקה' }]), ago(700));
    feedback(pid, 'הלקוח: להחליף מוזיקה', ago(700));
    // הערה שסשן העביר ללמידה בלבד
    feedback(pid, 'לא לשים טקסט על המסך כשיש קריינות', ago(600), 'note', 'editing');
    atNow();
    const m = autonomyMetrics(ctx, pid);
    expect(m.corrections).toBe(2);
    expect(m.clientCorrections).toBe(2);
  });

  it('אותה הערה על שוט שנרשמה שוב בכל שליחה לתיקון נספרת פעם אחת, עד שהשוט תוקן', () => {
    const pid = project();
    const [s1] = board(pid, 1);
    approval(pid, 'shot', s1, 'internal', 'changes_requested', OWNER, 'המצלמה סטטית', ago(900));
    approval(pid, 'shot', s1, 'internal', 'changes_requested', OWNER, 'המצלמה סטטית', ago(850));
    ev(pid, 'shot.revised', 'system', ago(800), { shotId: s1 });
    approval(pid, 'shot', s1, 'internal', 'changes_requested', OWNER, 'המצלמה סטטית', ago(700));
    atNow();
    expect(autonomyMetrics(ctx, pid).corrections).toBe(2);
  });

  it('תיקון של הטייס או של בדיקת האיכות = תיקון עצמי; ביצוע של מה שאוהד ענה = התיקון של אוהד', () => {
    const pid = project();
    const [s1, s2, s3] = board(pid, 3);
    const a = take(pid, s1, 'frame', 1, 'rejected', ago(1000));
    ev(pid, 'media.redo_requested', AUTOPILOT_ACTOR, ago(900), { mediaId: a, shotId: s1, kind: 'frame', feedback: 'עיניים מרוחות' });
    const b = take(pid, s2, 'frame', 1, 'rejected', ago(1000));
    ev(pid, 'media.regenerate', OWNER, ago(890), { previousId: b }, 'יצירה מחדש: תמונה v1 — תיקון לפי בדיקת האיכות');
    // אוהד ענה לטייס עם הערה, והטייס ביצע
    const r = run(pid);
    decision(r, pid, { gate: 'images', asked: ago(500), answered: ago(400), chosen: 'fix', by: 'owner', agreed: 0, note: 'המוצר לא נראה' });
    const c = take(pid, s3, 'frame', 1, 'rejected', ago(1000));
    ev(pid, 'media.redo_requested', AUTOPILOT_ACTOR, ago(399), { mediaId: c, shotId: s3, kind: 'frame', feedback: 'המוצר לא נראה' });
    atNow();
    const m = autonomyMetrics(ctx, pid);
    expect(m.selfFixes).toBe(2);
    expect(m.corrections).toBe(1);
  });

  it('קבלה בפעם הראשונה: בחירה בין וריאציות היא לא תיקון, הערה של אדם כן, תיקון של הטייס לא', () => {
    const pid = project();
    const [s1, s2, s3] = board(pid, 3);
    // שוט 1: שלוש וריאציות, נבחרה השנייה
    take(pid, s1, 'frame', 1, 'rejected', ago(1000));
    take(pid, s1, 'frame', 2, 'approved', ago(1000), ago(500));
    take(pid, s1, 'frame', 3, 'rejected', ago(1000));
    // שוט 2: אוהד ביקש תיקון
    const b1 = take(pid, s2, 'frame', 1, 'rejected', ago(1000));
    ev(pid, 'media.redo_requested', OWNER, ago(900), { mediaId: b1, shotId: s2, kind: 'frame', feedback: 'הידיים' });
    take(pid, s2, 'frame', 2, 'approved', ago(880), ago(500));
    // שוט 3: הטייס תיקן לבד
    const c1 = take(pid, s3, 'frame', 1, 'rejected', ago(1000));
    ev(pid, 'media.redo_requested', AUTOPILOT_ACTOR, ago(900), { mediaId: c1, shotId: s3, kind: 'frame', feedback: 'עיניים' });
    take(pid, s3, 'frame', 2, 'approved', ago(880), ago(500));
    // סטורי בורד: לשוט 2 הייתה בקשת תיקון לפני האישור
    approval(pid, 'shot', s2, 'internal', 'changes_requested', OWNER, 'זווית אחרת', ago(9000));
    // קריינות: טייק 2 נוצר עם הערה של אוהד
    take(pid, null, 'voiceover', 1, 'rejected', ago(2000));
    const v2 = take(pid, null, 'voiceover', 2, 'approved', ago(1500), ago(1400));
    ctx.db.prepare('UPDATE media SET note = ? WHERE id = ?').run('לאט יותר בסוף', v2);
    ev(pid, 'voiceover.requested', OWNER, sec(ago(1500), -1), { mediaId: v2, version: 2 });
    // תסריט: אושר בלי הערות
    approval(pid, 'script_version', 'v1', 'internal', 'approved', OWNER, '', ago(9500));
    atNow();
    const m = autonomyMetrics(ctx, pid);
    expect(area(m, 'image')).toMatchObject({ total: 3, firstPass: 2 });
    expect(area(m, 'storyboard')).toMatchObject({ total: 3, firstPass: 2 });
    expect(area(m, 'voice')).toMatchObject({ total: 1, firstPass: 0 });
    expect(area(m, 'script')).toMatchObject({ total: 1, firstPass: 1 });
    expect(area(m, 'motion')).toMatchObject({ total: 0, firstPass: 0 });
  });

  it('הערות שחזרו על כלל קיים: כל הערה פעם אחת, ורק של אדם', () => {
    const pid = project();
    const t = ago(100);
    for (const id of ['r1', 'r2'])
      ctx.db.prepare("INSERT INTO dna_rules (id, stage, rule, created_at, updated_at) VALUES (?, 'script', 'כלל', ?, ?)").run(id, t, t);
    const f1 = feedback(pid, 'בלי מקפים', ago(50));
    const f2 = feedback(pid, 'אושר', ago(40), 'approval');
    const evid = ctx.db.prepare('INSERT INTO dna_evidence (id, rule_id, project_id, feedback_id, text, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    evid.run(uid(), 'r1', pid, f1, 'x', t);
    evid.run(uid(), 'r2', pid, f1, 'x', t);
    evid.run(uid(), 'r1', pid, f2, 'x', t);
    atNow();
    expect(autonomyMetrics(ctx, pid).repeatCorrections).toBe(1);
  });
});

describe('autonomyMetrics — עצירות ומצב צל', () => {
  it('עצירות: שאלה של הטייס עם התראה = אחת, שעות חסומות באיחוד, לילה לפי שעון ישראל', () => {
    const pid = project();
    // 23:30 UTC = 01:30 בישראל
    attention(pid, '2026-03-05T23:30:00.000Z', '2026-03-06T00:30:00.000Z');
    // שתי התראות חופפות: 10–12 ו-11–13 = 3 שעות
    attention(pid, '2026-03-06T10:00:00.000Z', '2026-03-06T12:00:00.000Z');
    attention(pid, '2026-03-06T11:00:00.000Z', '2026-03-06T13:00:00.000Z');
    const r = run(pid);
    decision(r, pid, { key: 'k1', asked: '2026-03-06T14:00:00.000Z', answered: '2026-03-06T15:00:00.000Z', chosen: 'approve', by: 'owner', agreed: 1 });
    attention(pid, '2026-03-06T14:01:00.000Z', '2026-03-06T18:00:00.000Z');
    // אותה שאלה נשמרה שוב אחרי הפעלה מחדש
    decision(r, pid, { key: 'k1', asked: '2026-03-06T14:00:05.000Z', answered: '2026-03-06T15:00:00.000Z', chosen: 'approve', by: 'owner', agreed: 1 });
    atNow();
    const m = autonomyMetrics(ctx, pid);
    expect(m.stops).toBe(4);
    expect(m.blockedHours).toBe(5);
    expect(m.nightStops).toBe(1);
    expect(m.autopilot).toEqual({ runs: 1, waits: 0, ownerQuestions: 1 });
  });

  it('עצירה שעוד פתוחה נספרת עד עכשיו', () => {
    const pid = project();
    attention(pid, ago(90), null);
    atNow();
    expect(autonomyMetrics(ctx, pid).blockedHours).toBe(1.5);
  });

  it('מצב צל: 20 אחרונות ב-90% = מותר; טעות קריטית או מעט נתונים = לא; "עבר הזמן" לא נספר', () => {
    const pid = project();
    const r = run(pid);
    for (let i = 0; i < 25; i++) {
      const disagree = i === 10 || i === 20;
      decision(r, pid, { gate: 'script', asked: ago(3000 - i * 10), answered: ago(2995 - i * 10), chosen: disagree ? 'fix' : 'approve', by: i % 2 ? 'operator' : 'owner' });
    }
    decision(r, pid, { gate: 'script', asked: ago(100), answered: ago(90), chosen: 'approve', by: 'timeout' });
    for (let i = 0; i < 5; i++) decision(r, pid, { gate: 'storyboard', asked: ago(2000 - i), answered: ago(1990 - i), chosen: 'approve', by: 'owner', agreed: 1 });
    for (let i = 0; i < 20; i++) decision(r, pid, { gate: 'images', asked: ago(1500 - i), answered: ago(1400 - i), chosen: 'approve', by: 'owner', agreed: 1, critical: i === 3 ? 1 : 0 });
    atNow();
    const g = Object.fromEntries(autonomyMetrics(ctx, pid).gates.map((x) => [x.gate, x]));
    expect(g.script).toMatchObject({ total: 25, agreed: 23, critical: 0, last20: 0.9, canAutomate: true, label: 'אישור התסריט' });
    expect(g.storyboard).toMatchObject({ total: 5, last20: null, canAutomate: false });
    expect(g.images).toMatchObject({ total: 20, last20: 1, critical: 1, canAutomate: false });
  });
});

describe('autonomyMetrics — זמן, כסף ואיכות', () => {
  it('קרדיטים: הגבוה מבין הסנכרון והיומן לכל פרויקט, לא סכום; רזרבה שלא נשלחה לא נספרת', () => {
    ctx.clock.t = NOW - 1000 * 60_000;
    const a = project('א');
    const b = project('ב');
    const hfRun = (pid: string, credits = 0) => {
      const id = uid();
      ctx.db.prepare("INSERT INTO hf_runs (id, project_id, stage, scope, status, credits, requested_at) VALUES (?, ?, 'images', 'all', 'running', ?, ?)").run(id, pid, credits, ago(500));
      return id;
    };
    const item = (rid: string, pid: string, status: string, est: number, credits: number | null) =>
      ctx.db
        .prepare('INSERT INTO hf_run_items (id, run_id, project_id, shot_id, kind, variant, status, est_credits, credits, submitted_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)')
        .run(uid(), rid, pid, uid(), 'frame', status, est, credits, ago(400), ago(400));
    const ra = hfRun(a);
    item(ra, a, 'done', 10, 60);
    const rb = hfRun(b);
    item(rb, b, 'done', 40, 50);
    item(rb, b, 'unknown', 30, null);
    item(rb, b, 'queued', 999, null);
    item(rb, b, 'failed', 20, null);
    hfRun(b, 10);
    const usage = ctx.db.prepare('INSERT INTO project_usage (project_id, hf_credits, updated_at) VALUES (?, ?, ?)');
    usage.run(a, 100, ago(10));
    usage.run(b, 20, ago(10));
    atNow();
    expect(autonomyMetrics(ctx, a).credits).toBe(100);
    expect(autonomyMetrics(ctx, b).credits).toBe(90);
    const all = autonomyMetrics(ctx);
    expect(all.credits).toBe(190);
    expect(all.usd).toBe(7.6);
  });

  it('זמן: מהאפיון עד המוקדם מבין מסירה ואישור הסופי; שעות עבודה מהטיימר', () => {
    const pid = project('זמן', 60 * 60);
    ctx.db.prepare('UPDATE projects SET delivered_at = ? WHERE id = ?').run(ago(60 * 10), pid);
    ctx.db.prepare("INSERT INTO stage_gates (project_id, stage, approved_at) VALUES (?, 'editing', ?)").run(pid, ago(60 * 20));
    ctx.db.prepare("INSERT INTO time_entries (id, project_id, started_at, ended_at, created_at) VALUES (?, ?, ?, ?, ?)").run(uid(), pid, ago(300), ago(210), ago(300));
    ctx.db.prepare("INSERT INTO time_entries (id, project_id, started_at, ended_at, created_at) VALUES (?, ?, ?, NULL, ?)").run(uid(), pid, ago(30), ago(30));
    atNow();
    const m = autonomyMetrics(ctx, pid);
    expect(m.leadHours).toBe(40);
    expect(m.workHours).toBe(2);
  });

  it('ציון איכות: הדוח האחרון לכל פריט, ממוצע לפי נושא, בלי ציון = לא נכנס', () => {
    const pid = project();
    const rep = ctx.db.prepare('INSERT INTO quality_reports (id, project_id, subject, subject_id, score, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    rep.run(uid(), pid, 'script', 'v1', 70, ago(500));
    rep.run(uid(), pid, 'script', 'v1', 90, ago(400));
    rep.run(uid(), pid, 'images', 'm1', 80, ago(300));
    rep.run(uid(), pid, 'images', 'm2', 60, ago(300));
    rep.run(uid(), pid, 'voice', 'm3', null, ago(300));
    atNow();
    expect(autonomyMetrics(ctx, pid).qualityScore).toBe(80);
  });
});

describe('autonomyMetrics — סטודיו', () => {
  it('90 יום אחרונים בלבד, ומגמה לפי שבוע', () => {
    const pid = project();
    logRow(pid, 'owner', 'POST', '/api/projects/:id/storyboard/approve', new Date(NOW - 100 * 86_400_000).toISOString());
    logRow(pid, 'owner', 'POST', '/api/projects/:id/storyboard/approve', ago(60));
    logRow(pid, 'operator', 'POST', '/api/media/:mid/approve', new Date(NOW - 8 * 86_400_000).toISOString(), 'm1');
    attention(pid, ago(30), null);
    ctx.db.prepare('UPDATE projects SET delivered_at = ? WHERE id = ?').run(ago(20), pid);
    atNow();
    const m = autonomyMetrics(ctx);
    expect(m.interventions).toBe(2);
    expect(m.trend.at(-1)).toMatchObject({ interventions: 1, stops: 1, delivered: 1 });
    expect(m.trend.at(-2)!.interventions).toBe(1);
    expect(m.trend.reduce((a, w) => a + w.interventions, 0)).toBe(2);
  });

  it('מהיר על נפח של השרת החי (≈25 אלף אירועים)', () => {
    const ids = Array.from({ length: 30 }, (_, i) => project(`פרויקט ${i}`, 80 * 24 * 60));
    const types = ['shot.approved', 'media.ready', 'job.queued', 'project.progress', 'shot.updated', 'media.redo_requested', 'brief.updated', 'job.completed'];
    const ins = ctx.db.prepare('INSERT INTO events (id, project_id, type, actor, message, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const log = ctx.db.prepare('INSERT INTO action_log (id, at, actor, method, route, project_id, ref, status) VALUES (?, ?, ?, ?, ?, ?, ?, 200)');
    ctx.db.exec('BEGIN');
    for (let i = 0; i < 25_000; i++) {
      const at = new Date(NOW - (25_000 - i) * 300_000).toISOString();
      const type = types[i % types.length];
      ins.run(uid(), ids[i % 30], type, i % 3 ? 'system' : OWNER, 'm', json(type === 'project.progress' ? { attention: i % 2 === 0 } : { shotId: `s${i % 50}`, changed: ['imagePrompt'] }), at);
    }
    for (let i = 0; i < 3000; i++) log.run(uid(), new Date(NOW - (3000 - i) * 600_000).toISOString(), i % 4 ? 'owner' : 'operator', 'POST', '/api/shots/:sid/approve', ids[i % 30], `s${i}`);
    ctx.db.exec('COMMIT');
    atNow();
    autonomyMetrics(ctx);
    const t = performance.now();
    const m = autonomyMetrics(ctx);
    const ms = performance.now() - t;
    console.log(`[metrics] studio ${ms.toFixed(0)}ms, interventions ${m.interventions}`);
    expect(m.interventions).toBeGreaterThan(0);
    expect(ms).toBeLessThan(1000);
  });
});
