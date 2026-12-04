import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import * as dna from '../src/services/dna.js';
import { addLesson } from '../src/services/learning.js';
import * as cmd from '../src/workflow/commands.js';
import { makeCtx, projectWithBrief, type TestCtx } from './helpers.js';

type R = Record<string, unknown>;
const rule = (id: string, stage: string, text: string, extra: R = {}) => ({ id, stage, rule: text, strength: 'strong', ...extra });
const ids = (rules: Array<{ id: string }>) => rules.map((r) => r.id);
/** נושאים שונים לכללים רבים, כדי שלא ייראו כאותו כלל עם מספר אחר */
const NOUNS = 'שולחן כיסא חלון דלת מנורה ספר עט תיק כובע נעל מעיל שמיכה כרית ארון מדף מראה שעון טלפון מחשב מקלדת עכבר רמקול מיקרופון מצלמה עדשה חצובה תאורה צל ענן גשם שמש ירח כוכב הר נהר ים חוף עץ פרח דשא אבן חול גל רוח אש קרח גשר'.split(' ');
const topic = (i: number) => `${NOUNS[i % NOUNS.length]} ו${NOUNS[(i * 7 + 3) % NOUNS.length]}`;

const GENRES = [
  { id: 'app', label: 'סרטון אפליקציה', keywords: ['אפליקציה', 'מסך'] },
  { id: 'food', label: 'מזון', keywords: ['מסעדה', 'אוכל'] },
];

function world() {
  const ctx = makeCtx();
  const p = projectWithBrief(ctx); // אפליקציית כושר, לקוח 'Client'
  return { ctx, p };
}

describe('DNA scope resolution', () => {
  it('applies studio, matching genre, own client (normalized) and own project rules only', () => {
    const { ctx, p } = world();
    cmd.updateProject(ctx, p.id, { clientName: '"Acme Shoes"' });
    dna.importDna(ctx, {
      version: 1,
      rules: [
        rule('s.hook', 'script', 'ההוק בשתי השניות הראשונות'),
        rule('g.app', 'script', 'להראות מסך אמיתי של המוצר', { scope: 'genre:app' }),
        rule('g.food', 'script', 'להראות את המנה מקרוב', { scope: 'genre:food' }),
        rule('c.acme', 'script', 'שם המותג תמיד באנגלית', { scope: 'client:ACME shoes (old)' }),
        rule('c.other', 'script', 'טון רשמי בלבד', { scope: 'client:Other Co' }),
        rule('p.mine', 'script', 'הסוף בחוף הים', { scope: `project:${p.id}` }),
        rule('p.other', 'script', 'הסוף בהרים', { scope: 'project:someone-else' }),
        rule('s.board', 'storyboard', 'כל שוט עם פעולה אחת'),
      ],
      docs: { genres: GENRES },
    });
    expect(dna.projectGenres(ctx, p.id).map((g) => g.id)).toEqual(['app']);
    expect(ids(dna.rulesFor(ctx, p.id, ['script'])).sort()).toEqual(['c.acme', 'g.app', 'p.mine', 's.hook']);
    // תשובה מפורשת בשאלות המקדימות מוסיפה סוג
    ctx.db.prepare("INSERT INTO preflight (project_id, answers, updated_at) VALUES (?, ?, '2026-01-01')").run(p.id, JSON.stringify({ genre: 'food' }));
    expect(dna.projectGenres(ctx, p.id).map((g) => g.id)).toEqual(['food', 'app']);
    expect(ids(dna.rulesFor(ctx, p.id, ['script']))).toContain('g.food');
    // פרויקט אחר של לקוח אחר לא רואה את הכללים של הלקוח ושל הפרויקט
    const other = cmd.createProject(ctx, { name: 'Other', clientName: 'Other Co' });
    expect(ids(dna.rulesFor(ctx, other.id, ['script'])).sort()).toEqual(['c.other', 's.hook']);
  });

  it('moves client rules with the project when the client is renamed', () => {
    const { ctx, p } = world();
    cmd.updateProject(ctx, p.id, { clientName: 'Old Name' });
    dna.importDna(ctx, { version: 1, rules: [rule('c.old', 'script', 'שם המותג תמיד באנגלית', { scope: 'client:Old Name' })] });
    expect(ids(dna.rulesFor(ctx, p.id, ['script']))).toContain('c.old');
    cmd.updateProject(ctx, p.id, { clientName: 'New Name' });
    expect(ids(dna.rulesFor(ctx, p.id, ['script']))).toContain('c.old');
    const scope = (ctx.db.prepare("SELECT scope FROM dna_rules WHERE id = 'c.old'").get() as { scope: string }).scope;
    expect(scope).toBe('client:New Name');
  });

  it('keeps client rules on the old name while another project still uses it', () => {
    const { ctx, p } = world();
    cmd.updateProject(ctx, p.id, { clientName: 'Shared Co' });
    cmd.createProject(ctx, { name: 'Second', clientName: 'Shared Co' });
    dna.importDna(ctx, { version: 1, rules: [rule('c.shared', 'script', 'טון רשמי בלבד', { scope: 'client:Shared Co' })] });
    cmd.updateProject(ctx, p.id, { clientName: 'Other Brand' });
    const scope = (ctx.db.prepare("SELECT scope FROM dna_rules WHERE id = 'c.shared'").get() as { scope: string }).scope;
    expect(scope).toBe('client:Shared Co');
    expect(ids(dna.rulesFor(ctx, p.id, ['script']))).not.toContain('c.shared');
  });

  it('orders iron, strong, prefer and inside each by evidence', () => {
    const { ctx, p } = world();
    dna.importDna(ctx, {
      rules: [
        rule('r.a', 'script', 'כלל העדפה ראשון', { strength: 'prefer', evidenceCount: 9 }),
        rule('r.b', 'script', 'כלל חזק עם מעט ראיות', { evidenceCount: 1 }),
        rule('r.c', 'script', 'חוק ברזל של הסטודיו', { strength: 'iron' }),
        rule('r.d', 'script', 'כלל חזק עם הרבה ראיות', { evidenceCount: 7 }),
      ],
    });
    expect(ids(dna.rulesFor(ctx, p.id, ['script']))).toEqual(['r.c', 'r.d', 'r.b', 'r.a']);
  });
});

describe('DNA conflicts', () => {
  it('a narrower scope wins over a wider one on the same subject; elsewhere the studio rule stays', () => {
    const { ctx, p } = world();
    const other = cmd.createProject(ctx, { name: 'Other', clientName: 'Other Co' });
    dna.importDna(ctx, {
      rules: [
        rule('s.len', 'storyboard', 'מינימום 2 שניות לכל שוט', { area: 'אורך שוט', strength: 'iron' }),
        rule('c.len', 'storyboard', 'מינימום 3 שניות לכל שוט', { area: 'קצב', scope: 'client:Client' }),
        rule('c.song', 'audio', 'אסור מוזיקה עם שירה', { area: 'מוזיקה', scope: 'client:Client' }),
        rule('p.song', 'audio', 'מוזיקה עם שירה בסרטון הזה', { area: 'מוזיקה', scope: `project:${p.id}` }),
      ],
    });
    const mine = ids(dna.rulesFor(ctx, p.id, ['storyboard', 'audio']));
    expect(mine).toContain('c.len');
    expect(mine).not.toContain('s.len');
    expect(mine).toContain('p.song');
    expect(mine).not.toContain('c.song');
    expect(ids(dna.rulesFor(ctx, other.id, ['storyboard']))).toEqual(['s.len']);
  });

  it('in the same scope the later rule wins when they say the opposite; complementary rules both stay', () => {
    const { ctx, p } = world();
    dna.importDna(ctx, { rules: [rule('old', 'edit', 'להשתמש במעברי פייד בין סצנות', { area: 'מעברים' })] });
    ctx.advance(60);
    dna.importDna(ctx, {
      rules: [rule('new', 'edit', 'לא להשתמש במעברי פייד בין סצנות', { area: 'מעברים' }), rule('more', 'edit', 'מעבר רך רק כשהוא מוצדק בסיפור', { area: 'מעברים' })],
    });
    expect(ids(dna.rulesFor(ctx, p.id, ['edit'])).sort()).toEqual(['more', 'new']);
  });

  it('a learned genre rule does not override a studio iron rule; an explicit conflict follows the narrower scope', () => {
    const { ctx, p } = world();
    dna.importDna(ctx, {
      rules: [
        rule('s.text', 'storyboard', 'אסור טקסט על המסך כשיש קריינות', { strength: 'iron', area: 'טקסט' }),
        rule('g.text', 'storyboard', 'טקסט על המסך כשיש קריינות', { scope: 'genre:app', area: 'טקסט' }),
        rule('s.cut', 'edit', 'קאט נקי בין שוטים', { area: 'מעברים' }),
        rule('c.cut', 'edit', 'פייד לבן בכל מעבר', { area: 'מעברים', scope: 'client:Client', conflictsWith: 's.cut' }),
      ],
      docs: { genres: GENRES },
    });
    const got = ids(dna.rulesFor(ctx, p.id, ['storyboard', 'edit']));
    expect(got).toEqual(expect.arrayContaining(['s.text', 'g.text', 'c.cut']));
    expect(got).not.toContain('s.cut');
  });
});

describe('DNA prompt block and budget', () => {
  function many(ctx: TestCtx) {
    const rules: R[] = [];
    for (let i = 0; i < 3; i++) rules.push(rule(`iron.${i}`, 'storyboard', `חוק ברזל על ${topic(i + 40)}`, { strength: 'iron', why: 'כי זה נפסל בעבר שוב ושוב '.repeat(4) }));
    for (let i = 0; i < 40; i++) rules.push(rule(`strong.${String(i).padStart(2, '0')}`, 'storyboard', `שוט עם ${topic(i)} ${'פירוט '.repeat(8)}`, { evidenceCount: 100 - i, area: `תחום ${i}` }));
    for (let i = 0; i < 40; i++) rules.push(rule(`pref.${i}`, 'storyboard', `העדפה ל${topic(i + 20)} ${'הסבר '.repeat(12)}`, { strength: 'prefer', area: `העדפה ${i}` }));
    dna.importDna(ctx, { rules, docs: { persona: 'אני במאי קריאייטיב. '.repeat(30) } });
  }
  const lineIds = (text: string) => [...text.matchAll(/^- \[([^\]]+)\]/gm)].map((m) => m[1]);

  it('keeps every iron rule, then the strongest strong rules in order, and drops preferences first', () => {
    const { ctx, p } = world();
    many(ctx);
    const block = dna.dnaBlock(ctx, p.id, ['storyboard'], 3000);
    const got = lineIds(block);
    expect(block.length).toBeLessThanOrEqual(3000);
    expect(got.slice(0, 3)).toEqual(['iron.0', 'iron.1', 'iron.2']);
    expect(block.indexOf('IRON')).toBeLessThan(block.indexOf('STRONG'));
    const strong = got.filter((x) => x.startsWith('strong.'));
    expect(strong.length).toBeGreaterThan(5);
    // הזנב יוצא, לא כלל אקראי: הנכנסים הם בדיוק הראשונים לפי מספר הראיות
    expect(strong).toEqual(Array.from({ length: strong.length }, (_, i) => `strong.${String(i).padStart(2, '0')}`));
    expect(got.some((x) => x.startsWith('pref.'))).toBe(false);
    // מקום גדול: גם ההעדפות נכנסות
    expect(lineIds(dna.dnaBlock(ctx, p.id, ['storyboard'], 40_000)).filter((x) => x.startsWith('pref.'))).toHaveLength(40);
  });

  it('never drops an iron rule, only its reason, when the budget is tiny', () => {
    const { ctx, p } = world();
    many(ctx);
    const block = dna.dnaBlock(ctx, p.id, ['storyboard'], 200);
    expect(lineIds(block)).toEqual(['iron.0', 'iron.1', 'iron.2']);
    expect(block).not.toContain('נפסל בעבר');
    expect(dna.dnaBlock(ctx, p.id, ['delivery'])).toBe('');
  });

  it('puts the narrower scope first inside a strength level', () => {
    const { ctx, p } = world();
    dna.importDna(ctx, {
      rules: [
        ...Array.from({ length: 20 }, (_, i) => rule(`s.${i}`, 'script', `כלל סטודיו על ${topic(i)} ${'מילים '.repeat(10)}`, { evidenceCount: 50, area: `a${i}` })),
        rule('c.mine', 'script', 'כלל של הלקוח עם ראיה אחת', { scope: 'client:Client', evidenceCount: 1 }),
      ],
    });
    expect(lineIds(dna.dnaBlock(ctx, p.id, ['script'], 400))[0]).toBe('c.mine');
  });

  it('checks and checklist: iron and strong always, a preference only with a check', () => {
    const { ctx, p } = world();
    dna.importDna(ctx, {
      rules: [
        rule('r.i', 'image', 'ידיים שלמות', { strength: 'iron', check: 'לספור אצבעות', fix: 'ג׳נרציה מחדש' }),
        rule('r.s', 'image', 'אור טבעי'),
        rule('r.p1', 'image', 'רקע מאוכלס', { strength: 'prefer', check: 'יש דמות ברקע' }),
        rule('r.p2', 'image', 'גוון חם', { strength: 'prefer' }),
      ],
    });
    expect(ids(dna.dnaChecks(ctx, p.id, ['image']))).toEqual(['r.i', 'r.s', 'r.p1']);
    const list = dna.dnaChecklist(ctx, p.id, ['image']);
    expect(list).toContain('[r.i] (IRON) ידיים שלמות — check: לספור אצבעות — fix: ג׳נרציה מחדש');
    expect(list).not.toContain('[r.p2]');
    expect(dna.dnaChecklist(ctx, p.id, ['delivery'])).toBe('');
  });

  it('dnaContext: the storyboard gets the edit iron rules, everything fits one budget, repeated lessons drop', () => {
    const { ctx, p } = world();
    many(ctx);
    dna.importDna(ctx, {
      rules: [
        rule('e.len', 'edit', 'אסור שוט קצר מ-2 שניות', { strength: 'iron' }),
        rule('e.soft', 'edit', 'קאט על השקט שלפני המשפט'),
        rule('sc.hook', 'script', 'ההוק מראה את המוצר בשנייה הראשונה', { strength: 'iron' }),
      ],
    });
    for (let i = 0; i < 60; i++) addLesson(ctx, { area: 'storyboard', text: `לקח ארוך מספר ${i} ${'על התאורה והקומפוזיציה '.repeat(8)}` });
    addLesson(ctx, { area: 'storyboard', text: 'לא לעשות שוטים קצרים מ-2 שניות' });
    addLesson(ctx, { area: 'storyboard', text: 'שוטים קצרים מ-2 שניות מותרים בפתיחה' });
    const now = '2026-01-01T00:00:00Z';
    ctx.db
      .prepare("INSERT INTO skills (id, name, body, digest, areas, created_at, updated_at) VALUES ('k1', 'book', ?, '', ?, ?, ?)")
      .run('ספר הפקה. '.repeat(1500), JSON.stringify(['storyboard']), now, now);

    const sb = dna.dnaContext(ctx, p.id, 'storyboard');
    expect(sb.dna).toContain('[e.len]');
    expect(sb.dna).not.toContain('[e.soft]');
    expect(sb.dna).not.toContain('[sc.hook]');
    for (const i of [0, 1, 2]) expect(sb.dna).toContain(`[iron.${i}]`);
    const total = sb.dna!.length + sb.lessons!.reduce((n, l) => n + l.length + 3, 0) + sb.playbook!.length;
    expect(total).toBeLessThanOrEqual(dna.PROMPT_BUDGET.storyboard);
    expect(sb.lessons).not.toContain('לא לעשות שוטים קצרים מ-2 שניות');
    expect(sb.lessons).toContain('שוטים קצרים מ-2 שניות מותרים בפתיחה');
    expect(sb.playbook!.length).toBeGreaterThan(0);

    const sc = dna.dnaContext(ctx, p.id, 'script');
    expect(sc.dna).toContain('[sc.hook]');
    expect(sc.dna).not.toContain('[e.len]');
  });

  it('dnaContext without any DNA changes nothing', () => {
    const { ctx, p } = world();
    addLesson(ctx, { area: 'script', text: 'לקח' });
    const c = dna.dnaContext(ctx, p.id, 'script');
    expect(c.dna).toBeUndefined();
    expect(c.lessons).toBeUndefined();
  });

  it('lessonsBesideDna drops Hebrew rephrasings of a rule and keeps the opposite and fresh notes', () => {
    const { ctx, p } = world();
    dna.importDna(ctx, { rules: [rule('r.m', 'audio', 'בלי צפצופים ובלי רעשי מעבר בסאונד'), rule('r.n', 'script', 'מספרים בספרות ולא במילים')] });
    const lessons = [
      'אסור צפצוף או רעש מעבר בסאונד',
      '[Client] כותבים מספרים בספרות, לא במילים',
      'צפצופים בסאונד מותרים בפתיחה',
      'הערה אחרונה של הבעלים: בלי צפצופים בסאונד',
      'תאורה רכה',
    ];
    expect(dna.lessonsBesideDna(ctx, p.id, lessons)).toEqual(['צפצופים בסאונד מותרים בפתיחה', 'הערה אחרונה של הבעלים: בלי צפצופים בסאונד', 'תאורה רכה']);
  });
});

describe('DNA import', () => {
  const big = (n: number, tweak: (i: number) => R = () => ({})) =>
    Array.from({ length: n }, (_, i) =>
      rule(`r.${i}`, ['script', 'storyboard', 'image', 'edit'][i % 4], `כלל מספר ${i} עם ניסוח מלא וברור למדי`, { why: 'סיבה', evidence: 'ראיה', evidenceCount: 1 + (i % 9), ...tweak(i) }),
    );

  it('imports 400 rules in under a second, reports bad rows and keeps going; a re-import changes nothing', () => {
    const { ctx } = world();
    const bad = [{ stage: 'script', rule: 'בלי מזהה' }, { id: 'x.1', stage: 'nowhere', rule: 'שלב לא קיים' }, { id: 'x.2', stage: 'script', rule: 'קצ' }, 'not a rule', { id: 'r.3', stage: 'script', rule: 'מזהה כפול בקובץ' }];
    const file = { version: 1, rules: [...big(400), ...bad] };
    const t = performance.now();
    const out = dna.importDna(ctx, file);
    expect(performance.now() - t).toBeLessThan(1000);
    expect(out.added).toBe(400);
    expect(out.errors).toHaveLength(5);
    expect(out.errors[1]).toMatch(/^כלל 402 \(x\.1\)/);
    const v = dna.dnaVersion(ctx);
    const again = dna.importDna(ctx, file);
    expect([again.added, again.updated, again.kept]).toEqual([0, 0, 400]);
    expect(dna.dnaVersion(ctx)).toBe(v);
    expect(dna.listDna(ctx).counts.active).toBe(400);
    // בחירת הכללים לפרומפט רצה בכל כתיבה: גם עם 400 כללים היא מהירה
    const p = cmd.createProject(ctx, { name: 'P', clientName: 'X' });
    const t2 = performance.now();
    const c = dna.dnaContext(ctx, p.id, 'storyboard');
    expect(performance.now() - t2).toBeLessThan(500);
    expect(c.dna!.length).toBeGreaterThan(1000);
  });

  it('a changed text bumps the version and keeps the old text as evidence', () => {
    const { ctx } = world();
    dna.importDna(ctx, { rules: big(3) });
    const v = dna.dnaVersion(ctx);
    const out = dna.importDna(ctx, { rules: big(3, (i) => (i === 1 ? { rule: 'נוסח חדש לגמרי של הכלל' } : {})) });
    expect([out.updated, out.kept]).toEqual([1, 2]);
    const r = dna.getRule(ctx, 'r.1')!;
    expect([r.rule, r.version]).toEqual(['נוסח חדש לגמרי של הכלל', 2]);
    expect(dna.listEvidence(ctx, 'r.1').map((e) => e.text)).toContain('v1: כלל מספר 1 עם ניסוח מלא וברור למדי');
    expect(dna.dnaVersion(ctx)).not.toBe(v);
  });

  it('never overwrites an owner edit and never brings back what the owner turned off', () => {
    const { ctx } = world();
    dna.importDna(ctx, { rules: big(3) });
    dna.updateRule(ctx, 'r.0', { rule: 'הנוסח של הבעלים' });
    dna.setRuleStatus(ctx, 'r.2', 'off');
    const out = dna.importDna(ctx, { rules: big(3, (i) => ({ rule: `נוסח של הקובץ ${i} שונה`, evidence: 'ראיה חדשה מהקובץ', evidenceCount: 20, status: 'active' })) });
    expect([out.kept, out.off, out.updated]).toEqual([1, 1, 1]);
    const r0 = dna.getRule(ctx, 'r.0')!;
    expect(r0.rule).toBe('הנוסח של הבעלים');
    expect(r0.evidence).toContain('ראיה חדשה מהקובץ');
    expect(r0.evidenceCount).toBe(20);
    expect(dna.getRule(ctx, 'r.2')!.status).toBe('off');
  });

  it('a candidate stays a candidate when the file says active', () => {
    const { ctx } = world();
    dna.importDna(ctx, { rules: [rule('cand', 'script', 'מועמד שנלמד מהערה', { status: 'candidate' })] });
    dna.importDna(ctx, { rules: [rule('cand', 'script', 'מועמד שנלמד מהערה', { status: 'active' })] });
    expect(dna.getRule(ctx, 'cand')!.status).toBe('candidate');
    expect(dna.confirmCandidate(ctx, 'cand').status).toBe('active');
  });

  it('docs: list items are validated one by one, an owner-edited doc is not overwritten, an empty list keeps the old one', () => {
    const { ctx } = world();
    const out = dna.importDna(ctx, {
      docs: { genres: [...GENRES, { id: 'Bad Id!', label: 'x' }], pronunciation: [{ word: 'אפליקציה', say: 'אַפְּלִיקַצְיָה' }], persona: 'מנהל קריאייטיב', defaults: { answers: { voice: 'נשי', n: 3 }, policy: {} }, nope: 'x' },
    });
    expect(out.docs.sort()).toEqual(['defaults', 'genres', 'persona', 'pronunciation']);
    expect(out.errors.some((e) => e.startsWith('מסמך genres'))).toBe(true);
    expect(out.errors.some((e) => e.includes('nope'))).toBe(true);
    expect(dna.dnaGenres(ctx).map((g) => g.id)).toEqual(['app', 'food']);
    expect(dna.pronunciations(ctx)).toHaveLength(1);
    expect(dna.dnaDefaults(ctx).answers).toEqual({ voice: 'נשי', n: '3' });
    dna.putDoc(ctx, 'persona', 'הנוסח שלי');
    dna.importDna(ctx, { docs: { persona: 'נוסח מהקובץ', genres: [] } });
    expect(dna.getDoc(ctx, 'persona')).toBe('הנוסח שלי');
    expect(dna.dnaGenres(ctx)).toHaveLength(2);
    expect(() => dna.putDoc(ctx, 'genres', '[{"id":"BAD ID"}]')).toThrow(/לא נשמר/);
    expect(dna.dnaEdit(ctx)).toEqual({});
  });

  it('rejects a file with no rules and no docs', () => {
    const { ctx } = world();
    expect(() => dna.importDna(ctx, { version: 1 })).toThrow(/ריק/);
    expect(() => dna.importDna(ctx, { version: 2, rules: [] })).toThrow(/גרסת/);
  });

  it('works over the API: import, list, project preview', async () => {
    const { ctx, p } = world();
    const app = await buildApp(ctx);
    const imp = await app.inject({ method: 'POST', url: '/api/dna/import', payload: { version: 1, rules: big(5) } });
    expect(imp.statusCode).toBe(200);
    expect(imp.json().added).toBe(5);
    expect((await app.inject({ url: '/api/dna' })).json().counts.active).toBe(5);
    const add = await app.inject({ method: 'POST', url: '/api/dna/rules', payload: { stage: 'edit', rule: 'כלל שהבעלים כתב', strength: 'iron' } });
    expect(add.statusCode).toBe(200);
    expect(add.json().ownerEdited).toBe(true);
    const preview = (await app.inject({ url: `/api/projects/${p.id}/dna` })).json();
    expect(preview.context.storyboard.dna).toContain(add.json().id);
    expect((await app.inject({ url: '/api/dna/export' })).json().rules).toHaveLength(6);
    await app.close();
  });
});
