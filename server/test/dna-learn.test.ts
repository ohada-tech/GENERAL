import { describe, expect, it } from 'vitest';
import { autoCtx } from '../src/context.js';
import { drain } from '../src/jobs/worker.js';
import { ProviderError } from '../src/providers/types.js';
import * as dna from '../src/services/dna.js';
import { addDnaFeedback, dnaLearnHandler, dnaLearnSweep, maybeDnaLearn, requestDnaLearn } from '../src/services/dna-learn.js';
import * as learning from '../src/services/learning.js';
import * as cmd from '../src/workflow/commands.js';
import { makeCtx } from './helpers.js';

type TestCtx = ReturnType<typeof makeCtx>;

type Note = { feedbackId: string; text: string; client: string | null; projectId: string | null; kind: string };
type Decide = (n: Note) => Record<string, unknown> | Array<Record<string, unknown>> | null;

/** "מודל" מזויף: מסווג כל הערה לפי פונקציה, ורושם מה נשלח אליו */
function brain(ctx: TestCtx, decide: Decide) {
  const seen = { prompts: [] as string[], raw: null as unknown };
  (ctx.fake as any).json = async (name: string, _schema: object, _system: string, user: string) => {
    if (name === 'lessons') return { data: { lessons: [{ scope: 'global', area: 'general', text: 'לקח כללי' }] }, model: 'm' };
    seen.prompts.push(user);
    if (seen.raw) return { data: seen.raw, model: 'm' };
    const notes = user
      .split('NEW NOTES')[1]
      .split('\n')
      .filter((l) => l.startsWith('{'))
      .map((l) => JSON.parse(l) as Note);
    const items = notes.flatMap((n) =>
      [decide(n) ?? []].flat().map((x) => ({ feedbackId: n.feedbackId, verdict: 'one_off', ruleId: '', rule: '', why: '', stage: 'storyboard', area: '', scope: 'studio', strength: 'prefer', check: '', fix: '', ...x })),
    );
    return { data: { notes: items }, model: 'm' };
  };
  return seen;
}

function setup() {
  const ctx = makeCtx();
  const a = cmd.createProject(ctx, { name: 'A', clientName: 'Alpha' });
  const b = cmd.createProject(ctx, { name: 'B', clientName: 'Beta' });
  return { ctx, a, b };
}

const pending = (ctx: TestCtx) => Number((ctx.db.prepare('SELECT COUNT(*) AS n FROM feedback WHERE dna_seen = 0').get() as { n: number }).n);
const learned = (ctx: TestCtx) => dna.listDna(ctx).rules.filter((r) => r.origin === 'feedback');
const notes = (ctx: TestCtx, title: string) => (ctx.db.prepare('SELECT body FROM notifications WHERE title = ?').all(title) as Array<{ body: string }>).map((n) => n.body);
async function learnNow(ctx: TestCtx) {
  requestDnaLearn(ctx);
  await drain(ctx);
}

const ZOOM = { verdict: 'new', rule: 'בלי זום מהיר בשוטים', scope: 'studio', strength: 'iron', area: 'מצלמה', check: 'אין זום מהיר', fix: 'תנועה איטית' };

describe('DNA learning: when it runs', () => {
  it('waits for 3 notes or for an old one, and never without a writer', () => {
    const { ctx, a } = setup();
    learning.recordFeedback(ctx, a.id, 'image', 'הערה ראשונה');
    const jobs = () => ctx.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE type = 'dna.learn'").get() as { n: number };
    learning.recordFeedback(ctx, a.id, 'image', 'הערה שנייה');
    learning.recordFeedback(ctx, a.id, 'image', 'הערה שלישית');
    // אין מנוע עם json: ההערות ממתינות, שום משימה לא נוצרת
    expect(Number(jobs().n)).toBe(0);
    expect(() => requestDnaLearn(ctx)).toThrow(/אין מנוע/);
    brain(ctx, () => null);
    maybeDnaLearn(ctx, a.id);
    expect(Number(jobs().n)).toBe(1);
  });

  it('a single note is picked up by the sweep after 30 minutes', () => {
    const { ctx, a } = setup();
    brain(ctx, () => null);
    learning.recordFeedback(ctx, a.id, 'image', 'הערה בודדת');
    expect(dnaLearnSweep(ctx)).toBe(0);
    ctx.advance(31 * 60);
    expect(dnaLearnSweep(ctx)).toBe(1);
    // משימה כבר בדרך: לא עוד אחת
    expect(dnaLearnSweep(ctx)).toBe(0);
  });

  it('notes written by the autopilot never become owner feedback', () => {
    const { ctx, a } = setup();
    learning.recordFeedback(autoCtx(ctx), a.id, 'script', 'הערה של הטייס לעצמו');
    expect(addDnaFeedback(autoCtx(ctx), { text: 'גם זו' }).created).toBe(false);
    expect(pending(ctx)).toBe(0);
  });

  it('addDnaFeedback is idempotent by key and by text', () => {
    const { ctx, a } = setup();
    const one = addDnaFeedback(ctx, { text: 'אסור מקפים בקופי', source: 'memory', key: 'no-dashes' });
    expect(one.created).toBe(true);
    expect(addDnaFeedback(ctx, { text: 'אסור מקפים בקופי (נוסח מעודכן)', source: 'memory', key: 'no-dashes' }).created).toBe(false);
    expect(addDnaFeedback(ctx, { text: 'אסור מקפים בקופי', source: 'other' }).created).toBe(false);
    expect(addDnaFeedback(ctx, { text: 'הערה על פרויקט', projectId: a.id }).created).toBe(true);
    expect(() => addDnaFeedback(ctx, { text: '  ' })).toThrow();
    expect(pending(ctx)).toBe(2);
  });
});

describe('DNA learning: what it learns', () => {
  it('a new note is a candidate; the same idea again in another project makes it active (as strong, never iron) and notifies once', async () => {
    const { ctx, a, b } = setup();
    let candidateId = '';
    brain(ctx, (n) => (n.text.includes('זום') && !candidateId ? ZOOM : n.text.includes('זום') ? { verdict: 'covered', ruleId: candidateId } : null));
    learning.recordFeedback(ctx, a.id, 'storyboard', 'אסור זום מהיר, נראה זול');
    await learnNow(ctx);
    const [cand] = learned(ctx);
    candidateId = cand.id;
    expect(cand).toMatchObject({ status: 'candidate', scope: 'studio', strength: 'iron', rule: ZOOM.rule, checkHow: 'text' });
    expect(pending(ctx)).toBe(0);

    // אותו פרויקט, אותו יום: עדיין מועמד
    learning.recordFeedback(ctx, a.id, 'storyboard', 'שוב זום מהיר בשוט 4');
    await learnNow(ctx);
    expect(dna.getRule(ctx, candidateId)).toMatchObject({ status: 'candidate', evidenceCount: 2 });

    // פרויקט אחר: הישנות בלתי תלויה
    learning.recordFeedback(ctx, b.id, 'storyboard', 'למה יש פה זום מהיר?');
    await learnNow(ctx);
    expect(dna.getRule(ctx, candidateId)).toMatchObject({ status: 'active', strength: 'strong', evidenceCount: 3 });
    expect(notes(ctx, 'נלמד כלל חדש')).toHaveLength(1);
    expect(dna.listEvidence(ctx, candidateId)).toHaveLength(3);
  });

  it('a day apart in the same project also counts as independent; a near-identical "new" joins its twin', async () => {
    const { ctx, a } = setup();
    brain(ctx, (n) => (n.text.includes('זום') ? (n.text.includes('שוב') ? { ...ZOOM, rule: 'אסור זום מהיר בשוט' } : ZOOM) : null));
    learning.recordFeedback(ctx, a.id, 'storyboard', 'בלי זום מהיר');
    await learnNow(ctx);
    ctx.advance(25 * 3600);
    learning.recordFeedback(ctx, a.id, 'storyboard', 'שוב זום מהיר');
    await learnNow(ctx);
    const rules = learned(ctx);
    expect(rules).toHaveLength(1);
    expect(rules[0].status).toBe('active');
  });

  it('a covered note strengthens the active rule and is counted as a repeated correction', async () => {
    const { ctx, a } = setup();
    dna.importDna(ctx, { rules: [{ id: 'min2', stage: 'storyboard', rule: 'מינימום 2 שניות לשוט', strength: 'iron' }] });
    brain(ctx, () => ({ verdict: 'covered', ruleId: 'min2' }));
    learning.recordFeedback(ctx, a.id, 'storyboard', 'השוט הזה קצר מדי');
    await learnNow(ctx);
    expect(dna.getRule(ctx, 'min2')!.evidenceCount).toBe(2);
    expect((ctx.db.prepare('SELECT feedback_id FROM dna_evidence WHERE rule_id = ?').get('min2') as { feedback_id: string }).feedback_id).toBeTruthy();
  });

  it('a contradiction becomes a candidate that waits for the owner, even when repeated; confirming it retires the old rule', async () => {
    const { ctx, a, b } = setup();
    dna.importDna(ctx, { rules: [{ id: 'song', stage: 'audio', rule: 'בלי מוזיקה עם שירה', strength: 'strong', area: 'מוזיקה' }] });
    brain(ctx, () => ({ verdict: 'contradicts', ruleId: 'song', rule: 'מוזיקה עם שירה מתאימה לסרטונים', stage: 'audio', area: 'מוזיקה', strength: 'strong' }));
    learning.recordFeedback(ctx, a.id, 'audio', 'דווקא שיר עם מילים עובד פה יפה');
    await learnNow(ctx);
    learning.recordFeedback(ctx, b.id, 'audio', 'שיר עם מילים זה טוב');
    await learnNow(ctx);
    const [cand] = learned(ctx);
    expect(cand).toMatchObject({ status: 'candidate', conflictsWith: 'song', evidenceCount: 2 });
    expect(notes(ctx, 'הערה סותרת כלל קיים')).toHaveLength(1);
    expect(notes(ctx, 'הערה סותרת כלל קיים')[0]).toContain('בלי מוזיקה עם שירה');
    expect(dna.getRule(ctx, 'song')!.status).toBe('active');
    dna.confirmCandidate(ctx, cand.id);
    expect(dna.getRule(ctx, 'song')!.status).toBe('off');
    expect(dna.rulesFor(ctx, a.id, ['audio']).map((r) => r.id)).toEqual([cand.id]);
  });

  it('keeps client and project decisions out of the studio scope', async () => {
    const { ctx, a } = setup();
    brain(ctx, (n) =>
      n.text.startsWith('הלקוח')
        ? { verdict: 'new', rule: 'לוגו כחול בסוף הסרטון', scope: 'studio', stage: 'edit' }
        : n.text.includes('Alpha')
          ? { verdict: 'new', rule: 'השם Alpha תמיד באנגלית', scope: 'studio', stage: 'script' }
          : { verdict: 'new', rule: 'הסצנה האחרונה בחוף', scope: 'project:whatever', stage: 'storyboard' },
    );
    learning.recordFeedback(ctx, a.id, 'editing', 'הלקוח: הלוגו בסוף צריך להיות כחול');
    learning.recordFeedback(ctx, a.id, 'script', 'שם המותג Alpha נכתב באנגלית');
    learning.recordFeedback(ctx, a.id, 'storyboard', 'בסרטון הזה הסוף בחוף');
    await learnNow(ctx);
    const scopes = Object.fromEntries(learned(ctx).map((r) => [r.rule, r.scope]));
    expect(scopes).toEqual({ 'לוגו כחול בסוף הסרטון': 'client:Alpha', 'השם Alpha תמיד באנגלית': 'client:Alpha', 'הסצנה האחרונה בחוף': `project:${a.id}` });
  });

  it('approvals only strengthen; one-offs are marked seen without a rule', async () => {
    const { ctx, a } = setup();
    brain(ctx, () => ({ verdict: 'new', rule: 'כלל שלא אמור להיווצר' }));
    learning.recordFeedback(ctx, a.id, 'image', 'מעולה, מאושר', 'approval');
    await learnNow(ctx);
    expect(learned(ctx)).toHaveLength(0);
    expect(pending(ctx)).toBe(0);
  });
});

describe('DNA learning: nothing is lost', () => {
  it('a malformed answer or an omitted note leaves the notes pending', async () => {
    const { ctx, a } = setup();
    const seen = brain(ctx, (n) => (n.text.includes('ראשונה') ? ZOOM : null));
    learning.recordFeedback(ctx, a.id, 'storyboard', 'הערה ראשונה על זום');
    learning.recordFeedback(ctx, a.id, 'storyboard', 'הערה שהמודל השמיט');
    await learnNow(ctx);
    expect(pending(ctx)).toBe(1);
    // תשובה פגומה: נכשל בלי לסמן כלום
    seen.raw = { notes: 'not a list' };
    requestDnaLearn(ctx);
    await drain(ctx);
    expect(pending(ctx)).toBe(1);
    expect(learned(ctx)).toHaveLength(1);
    // מנוע שנגמר לו הקרדיט: מחכים בשקט (אותה משימה, אחרי ההמתנה לניסיון החוזר)
    seen.raw = null;
    ctx.advance(3600);
    (ctx.fake as any).json = async () => {
      throw new ProviderError('no quota', false, 'insufficient_quota');
    };
    const job = requestDnaLearn(ctx).jobId!;
    await drain(ctx);
    expect((ctx.db.prepare('SELECT status FROM jobs WHERE id = ?').get(job) as { status: string }).status).toBe('succeeded');
    expect(pending(ctx)).toBe(1);
  });

  it('persisting the same result twice counts nothing twice', async () => {
    const { ctx, a } = setup();
    dna.importDna(ctx, { rules: [{ id: 'min2', stage: 'storyboard', rule: 'מינימום 2 שניות לשוט', strength: 'iron' }] });
    brain(ctx, () => ({ verdict: 'covered', ruleId: 'min2' }));
    learning.recordFeedback(ctx, a.id, 'storyboard', 'קצר מדי');
    const r = await dnaLearnHandler.run(ctx, { projectId: a.id } as any);
    dnaLearnHandler.persist(ctx, { projectId: a.id } as any, r);
    const again = dnaLearnHandler.persist(ctx, { projectId: a.id } as any, r) as { seen: number };
    expect(again.seen).toBe(0);
    expect(dna.getRule(ctx, 'min2')!.evidenceCount).toBe(2);
  });
});

describe('Lessons distill wipe guard', () => {
  const rows = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ scope: 'global', area: 'image', text: `לקח מספר ${i + from}` }));
  const active = (ctx: TestCtx) => learning.listLessons(ctx).filter((l) => l.active);

  it('refuses an empty or shrunk set, keeps the old one and the notes undistilled', () => {
    const { ctx } = setup();
    learning.applyDistilled(ctx, rows(25), []);
    const before = active(ctx).map((l) => l.id).sort();
    for (const bad of [[], rows(10), [{ scope: 'global', area: 'image', text: '  ' }]]) {
      try {
        learning.applyDistilled(ctx, bad as any, []);
        throw new Error('should throw');
      } catch (e) {
        expect((e as ProviderError).code).toBe('distill_shrunk');
      }
    }
    expect(active(ctx).map((l) => l.id).sort()).toEqual(before);
  });

  it('keeps ids of unchanged lessons, saves the old set in history, accepts a modest shrink', () => {
    const { ctx } = setup();
    learning.applyDistilled(ctx, rows(25), []);
    const old = new Map(active(ctx).map((l) => [l.text, l.id]));
    ctx.advance(60);
    // 18 מתוך 25 (מעל 70%), אחד מהם רק עם פיסוק שונה, ואחד חדש
    const next = [...rows(17), { scope: 'global', area: 'image', text: 'לקח מספר 17!' }, { scope: 'global', area: 'image', text: 'לקח חדש' }];
    expect(learning.applyDistilled(ctx, next, [])).toBe(19);
    const now = active(ctx);
    expect(now).toHaveLength(19);
    expect(now.find((l) => l.text === 'לקח מספר 3')!.id).toBe(old.get('לקח מספר 3'));
    expect(now.find((l) => l.text === 'לקח מספר 17!')!.id).toBe(old.get('לקח מספר 17'));
    const h = ctx.db.prepare('SELECT old_count, new_count, old FROM lessons_history').all() as Array<{ old_count: number; new_count: number; old: string }>;
    expect(h.map((x) => [x.old_count, x.new_count])).toEqual([[25, 19]]);
    expect(JSON.parse(h[0].old)).toHaveLength(25);
  });

  it('a shrunk answer through the job leaves the feedback undistilled', async () => {
    const { ctx, a } = setup();
    learning.applyDistilled(ctx, rows(30), []);
    (ctx.fake as any).json = async () => ({ data: { lessons: rows(2) }, model: 'm' });
    learning.recordFeedback(ctx, a.id, 'image', 'הערה חדשה');
    await drain(ctx);
    expect(learning.pendingFeedbackCount(ctx)).toBe(1);
    expect(active(ctx)).toHaveLength(30);
  });
});
