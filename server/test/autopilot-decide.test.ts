/**
 * decide() טהור: תמונות מצב שנבנות ביד, בלי מסד ובלי רשת.
 * בסיס = הפקה שכל השלבים שלה גמורים; כל בדיקה משנה רק את מה שהיא בודקת.
 */
import { describe, expect, it } from 'vitest';
import { defaultPolicy, type AutopilotDecision, type AutopilotPolicy, type QualityIssue } from '@apos/shared';
import { decide } from '../src/services/autopilot/decide.js';
import type { Action, ActionRow, Decision, LipsyncItem, ScriptCheck, Snap, StageItem, TaskLite, VoiceTake } from '../src/services/autopilot/types.js';

const NOW = Date.parse('2026-01-01T10:00:00Z');
const T0 = '2026-01-01T09:00:00.000Z';
const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString();

const ver = (id: string, status: string, label = id, createdAt = at(5), source = 'ai') =>
  ({ id, projectId: 'p1', version: 1, major: 1, minor: 0, label, parentId: null, source, provider: 'openai', model: 'gpt', status, content: { title: `title ${id}`, logline: `logline ${id}` }, changeNote: '', createdBy: 'x', createdAt }) as never;

const check = (verdict: ScriptCheck['verdict'], score: number | null = verdict === 'pass' ? 85 : 60): ScriptCheck => ({ verdict, score, critical: [], issues: verdict === 'fail' ? ['הוק חלש'] : [], threshold: 72 });

const item = (n: number, o: Partial<StageItem> = {}): StageItem => ({
  shotId: `s${n}`,
  number: n,
  durationSec: 4,
  kind: 'gen',
  face: false,
  ownerOnly: false,
  mediaId: `m${n}`,
  status: 'approved',
  manual: false,
  qa: 'pass',
  qaNote: '',
  credits: 12,
  ...o,
});
const missingItem = (n: number, o: Partial<StageItem> = {}) => item(n, { mediaId: null, status: null, qa: null, ...o });

const take = (id: string, o: Partial<VoiceTake> = {}): VoiceTake => ({ mediaId: id, version: 1, status: 'ready', current: true, manual: false, qa: null, approved: false, note: '', ...o });
const vqa = (verdict: 'pass' | 'fail' | 'unsure', score = verdict === 'pass' ? 88 : 50, respell: Array<{ word: string; say: string }> = []) => ({ verdict, score, summary: `voice ${verdict}`, respell });

const act = (key: string, data: Record<string, unknown> = {}, min = 10): ActionRow => ({ key, at: at(min), step: 'brief', data });
const answered = (key: string, chosen: string): AutopilotDecision => ({
  id: key,
  runId: 'r1',
  projectId: 'p1',
  key,
  gate: '',
  type: 'gate',
  recommended: '',
  why: '',
  chosen,
  by: 'owner',
  chips: [],
  note: '',
  agreed: null,
  critical: false,
  askedAt: at(20),
  answeredAt: at(21),
});

type Over = { [K in keyof Snap]?: unknown } & { policyPatch?: Partial<AutopilotPolicy> };

/** הפקה גמורה: כל שלב מחזיר done, וההחלטה היא done */
function snap(o: Over = {}): Snap {
  const policy = { ...defaultPolicy(), clientApproval: 'skip' as const, ...(o.policyPatch ?? {}) };
  const s = {
    now: NOW,
    run: { id: 'r1', projectId: 'p1', status: 'running', step: 'brief', waitingFor: '', reason: '', policy, question: null, state: {}, spentCredits: 0, waitingSince: null, nextTickAt: null, startedAt: T0, updatedAt: T0, finishedAt: null },
    policy,
    project: { id: 'p1', name: 'P', briefCompletedAt: T0, settings: {} },
    actions: [] as ActionRow[],
    decisions: [] as AutopilotDecision[],
    workers: { agent: true, hf: true, edit: true, gpt: true, claude: true },
    jobs: [],
    ownerIdleSec: null,
    budget: { cap: 0, spent: 0, left: 0, daily: 0, today: 0 },
    kieReady: false,
    briefMissing: [],
    concept: { text: '', options: [], belowBar: false },
    script: { versions: [ver('v1', 'client_approved')], check: () => check('pass'), changesNote: () => '', failNotes: () => 'ממצאי QA' },
    voice: { needed: false, configured: true, hasVoice: true, textKey: 'tk', hasScript: true, takes: [], best: null },
    storyboard: { board: { id: 'b1', status: 'approved' }, shots: [1, 2, 3].map((n) => ({ id: `s${n}`, number: n })), matchesScript: true, scriptId: 'v1', reopened: false, fixing: [], hasMedia: true, artifact: 'a1', report: null, ownerNotes: [] },
    look: { needed: false, why: 'אין דמויות' },
    images: { gate: true, items: [item(1), item(2), item(3)] },
    animation: { gate: true, items: [item(1), item(2), item(3)] },
    lipsync: { items: [] },
    sound: { musicOn: false, music: null, musicFailed: '', sfx: [], gate: true },
    edit: { sig: 'sig1', missing: [], fails: [], last: null, gate: true, final: { mediaId: 'f1', editId: 'e1', status: 'approved', requestedAt: at(30) } },
    final: { report: null },
    tasks: [] as TaskLite[],
    hf: [],
  };
  const { policyPatch: _p, ...rest } = o;
  return { ...s, ...rest } as unknown as Snap;
}

const D = (s: Snap) => decide(s).decision;
const asAsk = (d: Decision) => {
  expect(d.type).toBe('ask');
  return d as Extract<Decision, { type: 'ask' }>;
};
const asDo = (d: Decision) => {
  expect(d.type, JSON.stringify(d).slice(0, 300)).toBe('do');
  return d as Extract<Decision, { type: 'do' }>;
};
const stepOf = (s: Snap, step: string) => decide(s).trace.find((t) => t.key === step)!;

/** כל ההחלטות שנבנו בקובץ — לבדיקה שרק הסרטון הסופי מאשר עריכה */
const seen: Decision[] = [];
const run = (s: Snap) => {
  const d = D(s);
  seen.push(d);
  return d;
};

describe('decide: baseline', () => {
  it('everything approved → done', () => {
    expect(run(snap())).toMatchObject({ type: 'done' });
  });
  it('brief missing fields → info question, never timed', () => {
    const q = asAsk(run(snap({ project: { id: 'p1', briefCompletedAt: null, settings: {} }, briefMissing: [{ field: 'audience', label: 'קהל' }] }))).question;
    expect(q.type).toBe('info');
    expect(q.timed).toBe(false);
  });
});

describe('decide: concept gate by trust level', () => {
  const options = (avg: number) => [0, 1, 2].map((i) => ({ title: `c${i}`, idea: 'i', avg: avg + i * 0.2, rejected: false, chosen: false, verdict: 'v' }));
  const withConcept = (trust: 1 | 2 | 3, belowBar: boolean) =>
    snap({ policyPatch: { trust }, script: { versions: [], check: () => check('pass'), changesNote: () => '', failNotes: () => '' }, concept: { text: '', options: options(belowBar ? 5 : 8), belowBar }, actions: [act('concept.propose:a1'), act('concept.propose:a2')] });

  it('trust 1 asks at the concept stop, timed, recommends the best', () => {
    const d = asAsk(run(withConcept(1, false)));
    expect(d.question.stop).toBe('concept');
    expect(d.question.recommended).toBe('pick2');
    expect(d.question.timed).toBe(true);
    expect(d.effects.pick2).toEqual([{ do: 'concept.choose', index: 2 }]);
  });
  it('trust 2 above the bar does not stop, moves on to writing the script', () => {
    const d = asDo(run(withConcept(2, false)));
    expect(d.action.do).toBe('script.generate');
  });
  it('trust 2 below the bar asks, untimed', () => {
    const d = asAsk(run(withConcept(2, true)));
    expect(d.question.stop).toBe('concept');
    expect(d.question.timed).toBe(false);
  });
  it('trust 2 below the bar: when the owner removed the concept stop from the studio defaults, it does not stop', () => {
    const s = withConcept(2, true);
    const d = asDo(run({ ...s, stopsOff: ['concept'] }));
    expect(d.action.do).toBe('script.generate');
  });
  it('trust 3 never stops at concept, even below the bar', () => {
    expect(asDo(run(withConcept(3, true))).action.do).toBe('script.generate');
  });
  it('below the bar with rounds left: proposes again avoiding the rejected titles', () => {
    const s = withConcept(1, true);
    (s as { actions: ActionRow[] }).actions = [act('concept.propose:a1')];
    const d = asDo(run(s));
    expect(d.key).toBe('concept.propose:a2');
    expect(d.action).toMatchObject({ do: 'concept.propose', avoid: ['c0', 'c1', 'c2'] });
  });
  it('an answered pick ends the gate', () => {
    const s = withConcept(1, false);
    const d = asAsk(D(s));
    (s as { decisions: AutopilotDecision[] }).decisions = [answered(d.question.key, 'pick0')];
    expect(asDo(run(s)).action.do).toBe('script.generate');
  });
});

describe('decide: script', () => {
  const scr = (versions: unknown[], checks: Record<string, ScriptCheck>) => ({ versions, check: (id: string) => checks[id] ?? check('unsure', null), changesNote: () => 'הערה', failNotes: () => 'ממצאי QA' });

  it('pass at trust 3 → approve without asking', () => {
    const d = asDo(run(snap({ policyPatch: { trust: 3 }, script: scr([ver('v2', 'draft')], { v2: check('pass') }) })));
    expect(d.key).toBe('script.approve:v2');
  });
  it('pass at trust 2 → script stop, timed, recommends approve', () => {
    const d = asAsk(run(snap({ policyPatch: { trust: 2 }, script: scr([ver('v2', 'draft')], { v2: check('pass') }) })));
    expect(d.question.stop).toBe('script');
    expect(d.question.recommended).toBe('approve');
    expect(d.question.timed).toBe(true);
  });
  it('unsure (no QA report) is never a pass: untimed question without a recommendation, even at trust 3', () => {
    const d = asAsk(run(snap({ policyPatch: { trust: 3 }, script: scr([ver('v2', 'draft')], {}) })));
    expect(d.question.recommended).toBe('');
    expect(d.question.timed).toBe(false);
  });
  it('fail → rewrite with the QA findings, counted per run', () => {
    const d = asDo(run(snap({ policyPatch: { trust: 3 }, script: scr([ver('v2', 'draft')], { v2: check('fail') }), actions: [act('script.rewrite:r1')] })));
    expect(d.key).toBe('script.rewrite:r2');
    expect(d.action).toEqual({ do: 'script.rewrite', versionId: 'v2', note: 'ממצאי QA' });
  });
  it('rewrite budget spent, no acceptance floor → untimed question recommending changes', () => {
    const d = asAsk(run(snap({ policyPatch: { trust: 3 }, script: scr([ver('v3', 'draft'), ver('v2', 'draft')], { v3: check('fail', 60), v2: check('fail', 70) }), actions: [act('script.rewrite:r1'), act('script.rewrite:r2')] })));
    expect(d.question.timed).toBe(false);
    expect(d.question.recommended).toBe('changes');
  });
  it('rewrite budget spent, acceptance floor met by an older version → chooses the best version', () => {
    const d = asDo(
      run(snap({ policyPatch: { trust: 3, scriptAcceptQa: 65 }, script: scr([ver('v3', 'draft'), ver('v2', 'draft')], { v3: check('fail', 62), v2: check('fail', 70) }), actions: [act('script.rewrite:r1'), act('script.rewrite:r2')] })),
    );
    expect(d.action).toEqual({ do: 'script.choose', versionId: 'v2' });
  });
  it('best version made before the run started does not count', () => {
    const d = asAsk(
      run(
        snap({
          policyPatch: { trust: 3, scriptAcceptQa: 65 },
          script: scr([ver('v3', 'draft'), ver('v2', 'draft', 'v2', '2025-12-31T00:00:00Z')], { v3: check('fail', 60), v2: check('fail', 90) }),
          actions: [act('script.rewrite:r1'), act('script.rewrite:r2')],
        }),
      ),
    );
    expect(d.question.timed).toBe(false);
  });
  it('internal approval with client approval = wait → waits for the client, untimed', () => {
    const d = asAsk(run(snap({ policyPatch: { clientApproval: 'wait' }, script: scr([ver('v2', 'internal_approved')], {}) })));
    expect(d.waitFor).toBe('client');
    expect(d.question.timed).toBe(false);
  });
});

describe('decide: voice takes and stations', () => {
  const v = (takes: VoiceTake[], best: string | null = null) => ({ needed: true, configured: true, hasVoice: true, textKey: 'tk', hasScript: true, takes, best: best ? { mediaId: best, score: 90, reasons: [] } : null });

  it('an unjudged take is checked first', () => {
    expect(asDo(run(snap({ voice: v([take('t1')]) }))).key).toBe('voice.qa:t1:a1');
  });
  it('passed take: trust 1 asks at the voice stop (timed)', () => {
    const d = asAsk(run(snap({ policyPatch: { trust: 1 }, voice: v([take('t1', { qa: vqa('pass') })], 't1') })));
    expect(d.question.stop).toBe('voice');
    expect(d.question.timed).toBe(true);
    expect(d.effects.accept).toEqual([{ do: 'voice.pick', mediaId: 't1' }]);
  });
  it('passed take: trust 2 holds it for the images station, trust 3 picks it', () => {
    expect(stepOf(snap({ policyPatch: { trust: 2 }, voice: v([take('t1', { qa: vqa('pass') })], 't1') }), 'voice').status).toBe('done');
    expect(asDo(run(snap({ policyPatch: { trust: 3 }, voice: v([take('t1', { qa: vqa('pass') })], 't1') }))).action).toEqual({ do: 'voice.pick', mediaId: 't1' });
  });
  it('failed take → another take with the respellings, within voTakes', () => {
    const d = asDo(run(snap({ policyPatch: { trust: 3 }, voice: v([take('t1', { qa: vqa('fail', 40, [{ word: 'תור', say: 'טור' }]) })]), actions: [act('voice.generate:tk:a1')] })));
    expect(d.key).toBe('voice.generate:tk:a2');
    expect(d.action).toEqual({ do: 'voice.generate', respell: [{ word: 'תור', say: 'טור' }] });
  });
  it('takes budget spent and nothing passed → untimed choice, not a silent pick', () => {
    const d = asAsk(
      run(snap({ policyPatch: { trust: 3 }, voice: v([take('t1', { qa: vqa('fail') }), take('t2', { qa: vqa('fail', 60) })]), actions: [act('voice.generate:tk:a1'), act('voice.generate:tk:a2'), act('voice.generate:tk:a3')] })),
    );
    expect(d.question.type).toBe('choice');
    expect(d.question.timed).toBe(false);
  });
  it('unsure take at trust 1 → timed gate that recommends continuing; the take is approved with the final film', () => {
    const s = (decisions: AutopilotDecision[] = []) => snap({ policyPatch: { trust: 1 }, voice: v([take('t1', { qa: vqa('unsure') })]), decisions });
    const d = asAsk(run(s()));
    expect(d.question.stop).toBe('voice');
    expect(d.question.recommended).toBe('later');
    expect(d.question.timed).toBe(true);
    expect(d.effects.later).toEqual([]);
    // "להמשיך": שלב הקריינות נגמר בלי אישור, והתחנה לא נשאלת שוב
    expect(stepOf(s([answered(d.question.key, 'later')]), 'voice').status).toBe('done');
  });
  it('unsure take at trust 3 / with the voice stop removed from the studio → no stop at all', () => {
    expect(stepOf(snap({ policyPatch: { trust: 3 }, voice: v([take('t1', { qa: vqa('unsure') })]) }), 'voice').status).toBe('done');
    expect(stepOf(snap({ policyPatch: { trust: 1 }, stopsOff: ['voice'], voice: v([take('t1', { qa: vqa('pass') })], 't1') }), 'voice').status).not.toBe('waiting');
  });
  it('unapproved unsure take reaching the sound step → provisional pick into the edit, no stop', () => {
    const d = asDo(
      run(
        snap({
          policyPatch: { trust: 1, music: 'none', sfx: false },
          voice: v([take('t1', { qa: vqa('unsure') })]),
          decisions: [{ ...answered('voice:tk:t1:1', 'later'), id: 'dv1' }],
          sound: { musicOn: false, music: null, musicFailed: '', sfx: [], gate: false },
          edit: { sig: 'sig1', missing: [], fails: [], last: null, gate: false, final: null },
        }),
      ),
    );
    expect(d.step).toBe('sound');
    expect(d.action).toEqual({ do: 'voice.pick', mediaId: 't1', provisional: true });
  });
  it('final review names the VO take in the film; approving the final records the take approval when the owner never approved it', () => {
    const editDone = { sig: 'sig1', missing: [], fails: [], last: { id: 'e1', status: 'done', mediaId: 'f1', error: '', round: 1, requestedAt: at(25), stage: '' }, gate: false, final: { mediaId: 'f1', editId: 'e1', status: 'ready', requestedAt: at(30) } };
    const base = { voice: v([take('t1', { version: 3, qa: vqa('unsure'), approved: true })]), edit: editDone, final: { report: { verdict: 'pass', issues: [], summary: 'ok', score: 90 } }, actions: [act('edit.run:sig1:a1', { editId: 'e1' }, 25)] };
    const q = asAsk(run(snap(base)));
    expect(q.question.stop).toBe('final');
    expect(q.question.text).toContain('קריינות בסרטון: טייק 3');
    expect(q.question.text).toContain('אישור הסרטון מאשר גם אותה');
    expect(q.question.items.some((i) => i.link === '/api/media/t1/file')).toBe(true);
    expect(q.effects.approve).toEqual([{ do: 'mark', data: { voiceApproved: 't1' } }, { do: 'stage.approve', stage: 'editing' }]);
    // הבעלים כבר אישר את הטייק (תשובה שלו שבחרה אותו): הסרטון לא מאשר אותו שוב
    const owned = asAsk(
      run(snap({ ...base, decisions: [{ ...answered('voice:tk:t1:1', 'accept'), id: 'dv9' }], actions: [...base.actions, act('ans:dv9:0', { mediaId: 't1' })] })),
    );
    expect(owned.question.text).not.toContain('עוד לא אישרת');
    expect(owned.effects.approve).toEqual([{ do: 'stage.approve', stage: 'editing' }]);
    // "עבר הזמן" הוא לא אישור של הבעלים
    const timedOut = asAsk(
      run(snap({ ...base, decisions: [{ ...answered('voice:tk:t1:1', 'accept'), id: 'dv8', by: 'timeout' }], actions: [...base.actions, act('ans:dv8:0', { mediaId: 't1' })] })),
    );
    expect(timedOut.question.text).toContain('עוד לא אישרת');
  });
});

describe('decide: storyboard QA', () => {
  const issue = (o: Partial<QualityIssue>): QualityIssue => ({ severity: 'fail', issue: 'בעיה', fix: 'תיקון', ...o }) as QualityIssue;
  const sb = (report: unknown, o: Record<string, unknown> = {}) => ({
    board: { id: 'b1', status: 'draft' },
    shots: [1, 2, 3].map((n) => ({ id: `s${n}`, number: n })),
    matchesScript: true,
    scriptId: 'v1',
    reopened: false,
    fixing: [],
    hasMedia: false,
    artifact: 'a1',
    report,
    ownerNotes: [],
    ...o,
  });
  const notDone = { images: { gate: false, items: [] }, animation: { gate: false, items: [] } };

  it('no report → runs QA', () => {
    expect(asDo(run(snap({ ...notDone, storyboard: sb(null) }))).key).toBe('storyboard.qa:b1:a1:a1');
  });
  it('film-wide fail with no media yet → full regeneration with the findings', () => {
    const d = asDo(run(snap({ ...notDone, storyboard: sb({ verdict: 'fail', summary: '', issues: [issue({ issue: 'הקריינות לא מכוסה' })] }) })));
    expect(d.key).toBe('storyboard.regen:1');
    expect(d.action).toMatchObject({ do: 'storyboard.generate', versionId: 'v1' });
  });
  it('per-shot fails → per-shot fixes, one note per shot', () => {
    const d = asDo(run(snap({ ...notDone, storyboard: sb({ verdict: 'fail', summary: '', issues: [issue({ shotId: 's2', shotNumber: 2 }), issue({ shotId: 's2', shotNumber: 2, issue: 'עוד' })] }) })));
    expect(d.key).toBe('storyboard.fix:r1');
    expect(d.action).toMatchObject({ do: 'storyboard.fix', items: [{ shotId: 's2' }] });
  });
  it('film-wide fail after one regeneration falls back to per-shot fixes', () => {
    const d = asDo(
      run(snap({ ...notDone, storyboard: sb({ verdict: 'fail', summary: '', issues: [issue({}), issue({ shotId: 's1', shotNumber: 1 })] }), actions: [act('storyboard.regen:1')] })),
    );
    expect(d.key).toBe('storyboard.fix:r1');
  });
  it('fix rounds spent → untimed gate offering one more round', () => {
    const d = asAsk(
      run(snap({ ...notDone, storyboard: sb({ verdict: 'fail', summary: '', issues: [issue({ shotId: 's1', shotNumber: 1 })] }), actions: [act('storyboard.fix:r1'), act('storyboard.fix:r2')] })),
    );
    expect(d.question.recommended).toBe('more');
    expect(d.question.timed).toBe(false);
  });
  it('pass: trust 3 approves, trust 1 asks (timed)', () => {
    const pass = { verdict: 'pass', summary: 'ok', issues: [] };
    expect(asDo(run(snap({ ...notDone, policyPatch: { trust: 3 }, storyboard: sb(pass) }))).action).toEqual({ do: 'storyboard.approve' });
    const q = asAsk(run(snap({ ...notDone, policyPatch: { trust: 1 }, storyboard: sb(pass) }))).question;
    expect(q.stop).toBe('storyboard');
    expect(q.timed).toBe(true);
  });
  it('unsure twice → untimed gate, never approved', () => {
    const d = asAsk(run(snap({ ...notDone, storyboard: sb({ verdict: 'unsure', summary: '?', issues: [] }), actions: [act('storyboard.qa:b1:a1:a1'), act('storyboard.qa:b1:a1:a2')] })));
    expect(d.question.recommended).toBe('');
    expect(d.question.timed).toBe(false);
  });
});

describe('decide: images — pilot before batch, stall guard', () => {
  const imgs = (items: StageItem[]) => ({ images: { gate: false, items }, animation: { gate: false, items: items.map((i) => missingItem(i.number)) } });

  it('nothing proven yet → a one-shot pilot', () => {
    const d = asDo(run(snap(imgs([missingItem(1), missingItem(2), missingItem(3)]))));
    expect(d.key).toBe('images.run:1');
    expect(d.action).toMatchObject({ do: 'agent', kind: 'hf_unlimited', stage: 'images', scope: 'pilot' });
  });
  it('pilot made but not judged yet → QA it, do not send the rest', () => {
    const d = asDo(run(snap({ ...imgs([item(1, { status: 'ready', qa: null }), missingItem(2), missingItem(3)]), actions: [act('images.run:1', { channel: 'agent', missing: ['s1', 's2', 's3'], scope: 'pilot' })] })));
    expect(d.action).toMatchObject({ do: 'agent', kind: 'qa', stage: 'images' });
  });
  it('pilot passed QA → the rest in one batch', () => {
    const d = asDo(run(snap({ ...imgs([item(1, { status: 'ready', qa: 'pass' }), missingItem(2), missingItem(3)]), actions: [act('images.run:1', { channel: 'agent', missing: ['s1', 's2', 's3'], scope: 'pilot' })] })));
    expect(d.key).toBe('images.run:2');
    expect(d.action).toMatchObject({ scope: 'all' });
  });
  it('two runs that produced nothing → ops question (untimed), not a third run', () => {
    const runs = [act('images.run:1', { channel: 'agent', missing: ['s2', 's3'], scope: 'all' }, 10), act('images.run:2', { channel: 'agent', missing: ['s2', 's3'], scope: 'all' }, 20)];
    const d = asAsk(run(snap({ ...imgs([item(1), missingItem(2), missingItem(3)]), actions: runs })));
    expect(d.question.type).toBe('ops');
    expect(d.question.key).toBe('ops:images.run.agent:1');
    expect(d.question.timed).toBe(false);
    // "נסה שוב" נותן עוד שני סבבים
    const after = snap({ ...imgs([item(1), missingItem(2), missingItem(3)]), actions: runs, decisions: [answered('ops:images.run.agent:1', 'retry')] });
    expect(asDo(run(after)).key).toBe('images.run:3');
  });
  it('all images pass at trust 2, animation free (unlimited) → images stop that may continue on timeout', () => {
    const d = asAsk(run(snap({ policyPatch: { trust: 2 }, images: { gate: false, items: [item(1, { status: 'ready' }), item(2, { status: 'ready' })] }, animation: { gate: false, items: [missingItem(1), missingItem(2)] } })));
    expect(d.question.stop).toBe('images');
    expect(d.question.recommended).toBe('approve');
    expect(d.question.timed).toBe(true);
    expect(d.question.cost).toBeNull();
  });
  it('images stop where continuing spends credits (credits route / a credits run queued) → never timed, cost shown', () => {
    const imgsReady = { gate: false, items: [item(1, { status: 'ready' }), item(2, { status: 'ready' })] };
    const budget = { cap: 1000, spent: 0, left: 1000, daily: 0, today: 0 };
    const credits = asAsk(run(snap({ policyPatch: { trust: 2, route: 'credits', capCredits: 1000 }, budget, images: imgsReady, animation: { gate: false, items: [missingItem(1), missingItem(2)] } })));
    expect(credits.question.timed).toBe(false);
    expect(credits.question.cost?.credits).toBe(24);
    const queued = asAsk(
      run(
        snap({
          policyPatch: { trust: 2 },
          images: imgsReady,
          animation: { gate: false, items: [missingItem(1), missingItem(2)] },
          hf: [{ id: 'h1', stage: 'animation', scope: 'all', status: 'queued', active: true, total: 1, done: 0, credits: 4, error: '', requestedAt: at(10), mine: false }],
        }),
      ),
    );
    expect(queued.question.timed).toBe(false);
  });
  it('final stop is never timed even when everything after it is free', () => {
    const d = asAsk(
      run(
        snap({
          edit: { sig: 'sig1', missing: [], fails: [], last: { id: 'e1', status: 'done', mediaId: 'f1', error: '', round: 1, requestedAt: at(25), stage: '' }, gate: false, final: { mediaId: 'f1', editId: 'e1', status: 'ready', requestedAt: at(30) } },
          final: { report: { verdict: 'pass', issues: [], summary: 'ok', score: 90 } },
          actions: [act('edit.run:sig1:a1', { editId: 'e1' }, 25)],
        }),
      ),
    );
    expect(d.question.stop).toBe('final');
    expect(d.question.timed).toBe(false);
  });
  it('studio removed the images stop → approves and moves on without asking', () => {
    const d = asDo(run(snap({ policyPatch: { trust: 2 }, stopsOff: ['images'], images: { gate: false, items: [item(1, { status: 'ready' }), item(2, { status: 'ready' })] }, animation: { gate: false, items: [missingItem(1), missingItem(2)] } })));
    expect(d.action).toEqual({ do: 'stage.approve', stage: 'images' });
  });
});

describe('decide: payment, owner-only models, faces', () => {
  const anim = (items: StageItem[], policyPatch: Partial<AutopilotPolicy> = {}, extra: Over = {}) =>
    snap({ policyPatch: { trust: 3, ...policyPatch }, animation: { gate: false, items }, sound: { musicOn: true, music: { mediaId: 'mu', status: 'ready' }, musicFailed: '', sfx: [], gate: false }, actions: [act('sound.sfx:1')], ...extra });

  it('faces on unlimited with cap 0 → one payment question, never timed', () => {
    const d = asAsk(run(anim([missingItem(1, { face: true }), missingItem(2)])));
    expect(d.question.type).toBe('payment');
    expect(d.question.timed).toBe(false);
    expect(d.question.recommended).toBe('pay');
    expect(d.question.cost?.credits).toBe(12);
  });
  it('faces on unlimited with cap 0, owner chose unlimited → browser run, never a credits run', () => {
    const d = asDo(run(anim([missingItem(1, { face: true }), item(2)], {}, { decisions: [answered('pay:animation:faces:1', 'unlimited')] })));
    expect(d.action.do).toBe('agent');
  });
  it('faces on unlimited with cap 0 even after "pay" (cap not raised) → still no credits run', () => {
    const d = run(anim([missingItem(1, { face: true }), item(2)], {}, { decisions: [answered('pay:animation:faces:1', 'pay')] }));
    expect(d.type === 'do' && d.action.do === 'hf').toBe(false);
  });
  it('faces with a cap → credits run for faces only, inside the cap', () => {
    const d = asDo(run(anim([missingItem(1, { face: true }), item(2)], { capCredits: 100 }, { budget: { cap: 100, spent: 0, left: 100, daily: 0, today: 0 } })));
    expect(d.action).toMatchObject({ do: 'hf', stage: 'animation', group: 'faces' });
  });
  it('credits route over the cap → payment question, never timed', () => {
    const d = asAsk(run(anim([item(1), missingItem(2)], { route: 'credits' }, { budget: { cap: 0, spent: 0, left: 0, daily: 0, today: 0 } })));
    expect(d.question.type).toBe('payment');
    expect(d.question.timed).toBe(false);
  });
  it('one job over maxJobCredits → payment question even with room in the cap', () => {
    const d = asAsk(run(anim([item(1), missingItem(2, { credits: 150 })], { route: 'credits', capCredits: 1000 }, { budget: { cap: 1000, spent: 0, left: 1000, daily: 0, today: 0 } })));
    expect(d.question.type).toBe('payment');
    expect(d.question.timed).toBe(false);
  });
  it('owner-only model: default allow → generate; ask → untimed choice; replace → swap the model', () => {
    const items = [item(1), missingItem(2, { ownerOnly: true })];
    expect(asDo(run(anim(items))).action).toMatchObject({ do: 'agent', kind: 'hf_unlimited', stage: 'animation' });
    const q = asAsk(run(anim(items, { ownerOnlyModels: 'ask' }))).question;
    expect(q.type).toBe('choice');
    expect(q.timed).toBe(false);
    expect(asDo(run(anim(items, { ownerOnlyModels: 'replace' }))).action).toEqual({ do: 'shots.model', shotIds: ['s2'] });
    expect(asDo(run(anim(items, { ownerOnlyModels: 'allow' }))).action).toMatchObject({ do: 'agent', kind: 'hf_unlimited', stage: 'animation' });
  });
  it('owner said he runs it himself → waits for his upload, nothing generated for that shot', () => {
    const ask = { ownerOnlyModels: 'ask' as const };
    const d = asAsk(run(anim([item(1), missingItem(2, { ownerOnly: true })], ask, { decisions: [answered(asAsk(D(anim([item(1), missingItem(2, { ownerOnly: true })], ask))).question.key, 'self')] })));
    expect(d.question.type).toBe('info');
    expect(d.question.timed).toBe(false);
  });
});

describe('decide: final review', () => {
  const fin = (report: unknown, extra: Over = {}) =>
    snap({
      edit: { sig: 'sig1', missing: [], fails: [], last: { id: 'e1', status: 'done', mediaId: 'f1', error: '', round: 1, requestedAt: at(25), stage: '' }, gate: false, final: { mediaId: 'f1', editId: 'e1', status: 'ready', requestedAt: at(30) } },
      final: { report },
      actions: [act('edit.run:sig1:a1', { editId: 'e1' }, 25)],
      ...extra,
    });

  it('passed final QA → final stop: protected, never timed, approve = stage.approve editing', () => {
    for (const trust of [1, 2, 3] as const) {
      const s = fin({ verdict: 'pass', issues: [], summary: 'ok', score: 92 }, { policyPatch: { trust } });
      const d = asAsk(run(s));
      expect(d.question.stop).toBe('final');
      expect(d.question.recommended).toBe('approve');
      expect(d.question.timed).toBe(false);
      expect(d.effects.approve).toEqual([{ do: 'stage.approve', stage: 'editing' }]);
    }
  });
  it('no final QA yet → runs QA before asking', () => {
    expect(asDo(run(fin(null))).action).toMatchObject({ do: 'agent', kind: 'final_qa' });
  });
  it('malformed / unsure final QA twice → asked without recommendation, still untimed', () => {
    const d = asAsk(run(fin({ verdict: 'unsure', issues: [], summary: '', score: null }, { actions: [act('edit.run:sig1:a1', { editId: 'e1' }, 25), act('qa:f1:a1'), act('qa:f1:a2')] })));
    expect(d.question.stop).toBe('final');
    expect(d.question.recommended).toBe('');
    expect(d.question.timed).toBe(false);
  });
  it('only the final review approves the edit', () => {
    const touches = (a: Action) => a.do === 'stage.approve' && a.stage === 'editing';
    for (const d of seen) {
      if (d.type === 'do') expect(touches(d.action)).toBe(false);
      if (d.type === 'ask') {
        const any = Object.values(d.effects).flat().some(touches);
        expect(any).toBe(d.question.stop === 'final');
      }
    }
    expect(seen.length).toBeGreaterThan(30);
  });
});

describe('decide: review fixes', () => {
  const anim = (items: StageItem[], policyPatch: Partial<AutopilotPolicy> = {}, extra: Over = {}) =>
    snap({ policyPatch: { trust: 3, ...policyPatch }, animation: { gate: false, items }, sound: { musicOn: true, music: { mediaId: 'mu', status: 'ready' }, musicFailed: '', sfx: [], gate: false }, actions: [act('sound.sfx:1')], ...extra });
  const task = (o: Partial<TaskLite>): TaskLite => ({ id: 't1', kind: 'look', stage: 'look', scope: 'all', active: false, running: false, outcome: 'done', produced: null, expected: null, blockedBy: [], data: {}, result: '', requestedAt: at(10), finishedAt: at(12), mine: true, ...o });

  it('owner runs the owner-only shots himself → the browser run names only the other shots', () => {
    const items = [item(1), missingItem(2), missingItem(3, { ownerOnly: true })];
    const key = asAsk(D(anim(items, { ownerOnlyModels: 'ask' }))).question.key;
    const d = asDo(run(anim(items, { ownerOnlyModels: 'ask' }, { decisions: [answered(key, 'self')] })));
    expect(d.action).toMatchObject({ do: 'agent', kind: 'hf_unlimited', stage: 'animation', shotIds: ['s2'], track: ['s2'] });
    // בקרדיטים: אותה רשימה מפורשת להרצה
    const c = asDo(run(anim(items, { ownerOnlyModels: 'ask', route: 'credits', capCredits: 1000 }, { decisions: [answered(key, 'self')], budget: { cap: 1000, spent: 0, left: 1000, daily: 0, today: 0 } })));
    expect(c.action).toMatchObject({ do: 'hf', stage: 'animation', shotIds: ['s2'], track: ['s2'] });
  });

  it('credits pilot sends exactly the one shot it priced', () => {
    const d = asDo(run(anim([missingItem(1), missingItem(2), missingItem(3)], { route: 'credits', capCredits: 1000 }, { budget: { cap: 1000, spent: 0, left: 1000, daily: 0, today: 0 } })));
    expect(d.action).toMatchObject({ do: 'hf', scope: 'pilot', shotIds: ['s1'], track: ['s1', 's2', 's3'] });
  });

  it('animation split between credits (faces) and the browser: each run tracks only its own shots, so a stall is caught', () => {
    const items = [item(3), missingItem(1, { face: true }), missingItem(2)];
    const budget = { cap: 100, spent: 0, left: 100, daily: 0, today: 0 };
    const first = asDo(run(anim(items, { capCredits: 100 }, { budget })));
    expect(first.action).toMatchObject({ do: 'hf', track: ['s1'] });
    // הדפדפן תפוס? לא — ההרצה בקרדיטים רצה; הדפדפן מקבל רק את שלו
    const agent = asDo(run(anim(items, { capCredits: 100 }, { budget, hf: [{ id: 'h1', stage: 'animation', scope: 'all', status: 'running', active: true, total: 1, done: 0, credits: 12, error: '', requestedAt: at(10), mine: true }] })));
    expect(agent.action).toMatchObject({ do: 'agent', shotIds: ['s2'], track: ['s2'] });
    // שתי הרצות פנים שלא ייצרו כלום, בזמן שבדפדפן עוד חסר שוט 2 → שאלה, לא הרצה שלישית
    const runs = [act('animation.run:1', { channel: 'hf', runId: 'h1', missing: ['s1'], scope: 'all' }, 10), act('animation.run:2', { channel: 'agent', taskId: 'x', missing: ['s2'], scope: 'all' }, 11), act('animation.run:3', { channel: 'hf', runId: 'h2', missing: ['s1'], scope: 'all' }, 20)];
    const q = asAsk(run(anim(items, { capCredits: 100 }, { budget, actions: [act('sound.sfx:1'), ...runs] })));
    expect(q.question.key).toBe('ops:animation.run.hf:1');
  });

  it('second final-QA round on the same shot redoes the frame AND the clip', () => {
    const s = snap({
      images: { gate: true, items: [item(1, { mediaId: 'i1' }), item(2, { mediaId: 'i2' }), item(3, { mediaId: 'i3' })] },
      edit: { sig: 'sig1', missing: [], fails: [], last: { id: 'e2', status: 'done', mediaId: 'f2', error: '', round: 2, requestedAt: at(35), stage: '' }, gate: false, final: { mediaId: 'f2', editId: 'e2', status: 'ready', requestedAt: at(40) } },
      final: { report: { verdict: 'fail', summary: '', score: 50, issues: [{ severity: 'fail', issue: 'יד שבורה', fix: '', source: 'llm', level: 'shot', shotId: 's1', shotNumber: 1 }] } },
      actions: [act('edit.run:sig1:a1', { editId: 'e2' }, 25), act('qa.fix:f1', { shotIds: ['s1'] }, 20)],
    });
    const d = asDo(run(s));
    expect(d.action).toMatchObject({ do: 'media.redo' });
    expect((d.action as Extract<Action, { do: 'media.redo' }>).items.map((i) => i.mediaId)).toEqual(['i1', 'm1']);
  });

  it('"continue without music" also sets the policy, so sound prep does not turn music back on', () => {
    const s = snap({ sound: { musicOn: true, music: null, musicFailed: 'x', sfx: [], gate: false }, actions: [act('sound.sfx:1'), act('sound.music:a1'), act('sound.music:a2')] });
    const q = asAsk(run(s));
    expect(q.question.key).toBe('ops:music:1');
    expect(q.effects.skip).toEqual([{ do: 'policy.set', patch: { music: 'none' } }, { do: 'settings.set', patch: { music: false } }]);
    const after = snap({ policyPatch: { music: 'none' }, sound: { musicOn: false, music: null, musicFailed: 'x', sfx: [], gate: false }, actions: [act('sound.sfx:1'), act('sound.music:a1'), act('sound.music:a2')], decisions: [answered('ops:music:1', 'skip')] });
    expect(asDo(run(after)).action).toEqual({ do: 'stage.approve', stage: 'audio' });
  });

  it('look gate "again" dispatches the new search from the step itself (tracked), not as an untracked effect', () => {
    const base = { policyPatch: { trust: 2 as const }, tasks: [task({ data: { characters: [{ source: 'new', name: 'x' }] } })], actions: [act('look:b1:a1', { taskId: 't1' })] };
    const q = asAsk(run(snap(base)));
    expect(q.question.key).toBe('look:gate:t1:1');
    expect(q.effects.again).toEqual([]);
    const d = asDo(run(snap({ ...base, decisions: [answered('look:gate:t1:1', 'again')] })));
    expect(d.key).toBe('look:b1:a2');
    expect(d.action).toMatchObject({ do: 'agent', kind: 'look' });
  });

  it('trust 2 new character: the look stop the owner removed from the studio defaults is honored (no look gate)', () => {
    const base = { policyPatch: { trust: 2 as const }, tasks: [task({ data: { characters: [{ source: 'new', name: 'x' }] } })], actions: [act('look:b1:a1', { taskId: 't1' })] };
    expect(asAsk(run(snap(base))).question.key).toBe('look:gate:t1:1');
    const out = run(snap({ ...base, stopsOff: ['look'] }));
    expect(out.type === 'ask' && out.question.key.startsWith('look:gate:')).toBe(false);
  });

  it('new character look stop: may continue on timeout only when what follows is free; on credits it waits for the owner', () => {
    const base = { tasks: [task({ data: { characters: [{ source: 'new', name: 'x' }] } })], actions: [act('look:b1:a1', { taskId: 't1' })] };
    const free = asAsk(run(snap({ ...base, policyPatch: { trust: 2 as const } })));
    expect(free.question.stop).toBe('look');
    expect(free.question.timed).toBe(true);
    expect(free.question.why).toContain('בלי קרדיטים');
    const paid = asAsk(run(snap({ ...base, policyPatch: { trust: 2 as const, route: 'credits', capCredits: 1000 }, budget: { cap: 1000, spent: 0, left: 1000, daily: 0, today: 0 } })));
    expect(paid.question.timed).toBe(false);
    expect(paid.question.why).toContain('מחכים לך');
  });

  it('concept "I will write it" waits for the owner text; continues only once the brief holds his own idea', () => {
    const options = [0, 1, 2].map((i) => ({ title: `c${i}`, idea: 'i', avg: 8 + i * 0.2, rejected: false, chosen: false, verdict: 'v' }));
    const mk = (text: string, chosen = -1, decisions: AutopilotDecision[] = []) =>
      snap({ policyPatch: { trust: 1 }, script: { versions: [], check: () => check('pass'), changesNote: () => '', failNotes: () => '' }, concept: { text, options: options.map((o, i) => ({ ...o, chosen: i === chosen })), belowBar: false }, actions: [act('concept.propose:a1')], decisions });
    const key = asAsk(D(mk(''))).question.key;
    const waiting = asAsk(run(mk('', -1, [answered(key, 'mine')])));
    expect(waiting.question).toMatchObject({ key: 'concept:mine:1', type: 'info', timed: false });
    // עדיין הכיוון של המכונה בשדה: לא ממשיכים
    expect(asAsk(run(mk('c2 text', 2, [answered(key, 'mine')]))).question.key).toBe('concept:mine:1');
    expect(asDo(run(mk('my own idea', -1, [answered(key, 'mine')]))).action.do).toBe('script.generate');
  });

  it('reopened storyboard: no owner action on record counts as idle; an open question is kept while he works; a new reopen is a new question', () => {
    const board = (o: Record<string, unknown> = {}) => ({ board: { id: 'b1', status: 'draft' }, shots: [1, 2, 3].map((n) => ({ id: `s${n}`, number: n })), matchesScript: true, scriptId: 'v1', reopened: true, reopenKey: 'k1', fixing: [], hasMedia: true, artifact: 'a1', report: null, ownerNotes: [], ...o });
    // flight:1 כבר נעשה, כדי שההמתנה לא תתחלף בבדיקת המוכנות שרצה ברקע
    const notDone = { images: { gate: false, items: [] }, animation: { gate: false, items: [] }, actions: [act('flight:1')] };
    const q = asAsk(run(snap({ ...notDone, storyboard: board(), ownerIdleSec: null })));
    expect(q.question.key).toBe('storyboard:reopened:b1:k1:1');
    const open = { ...snap({}).run, question: { ...q.question, deadline: null } };
    expect(asAsk(run(snap({ ...notDone, storyboard: board(), ownerIdleSec: 300, run: open }))).question.key).toBe('storyboard:reopened:b1:k1:1');
    expect(D(snap({ ...notDone, storyboard: board(), ownerIdleSec: 300 })).type).toBe('wait');
    // "סיימתי" על הפתיחה הקודמת לא חל על פתיחה חדשה
    const d = run(snap({ ...notDone, storyboard: board({ reopenKey: 'k2' }), ownerIdleSec: 900, decisions: [answered('storyboard:reopened:b1:k1:1', 'continue')] }));
    expect(asAsk(d).question.key).toBe('storyboard:reopened:b1:k2:1');
  });

  it('"keep" next to a client-approved script makes an identical internal copy: not sent to the client again', () => {
    const copy = { ...(ver('v4', 'internal_approved', '4') as object), content: (ver('v3', 'client_approved') as { content: unknown }).content } as never;
    const s = snap({ policyPatch: { clientApproval: 'wait' }, script: { versions: [copy, ver('v3', 'client_approved', '3')], check: () => check('pass'), changesNote: () => '', failNotes: () => '' } });
    expect(stepOf(s, 'script').status).toBe('done');
    expect(run(s).type).toBe('done');
  });

  it('a voice "another take" answered on a gate counts as a take: no second take on top of it', () => {
    const fail = (id: string) => take(id, { qa: vqa('fail') });
    const voice = { needed: true, configured: true, hasVoice: true, textKey: 'tk', hasScript: true, takes: [fail('t1'), fail('t2'), fail('t3'), fail('t4')], best: null };
    const acts = [act('voice.generate:tk:a1'), act('voice.generate:tk:a2'), act('voice.generate:tk:a3')];
    const d = run(snap({ policyPatch: { trust: 3 }, voice, actions: acts, decisions: [answered('voice:tk:t3:1', 'another')] }));
    expect(asAsk(d).question.key).toBe('voice:tk:stuck:1');
    // בשאלת "אף טייק לא עבר" — "עוד טייק" רק מגדיל את התקציב, והטייק יוצא פעם אחת מההחלטה
    expect(asAsk(d).effects.another).toEqual([]);
    const next = asDo(run(snap({ policyPatch: { trust: 3 }, voice, actions: acts, decisions: [answered('voice:tk:t3:1', 'another'), answered('voice:tk:stuck:1', 'another')] })));
    expect(next.action.do).toBe('voice.generate');
  });

  it('owner-only replacement names the model that will really be used', () => {
    const items = [item(1), missingItem(2, { ownerOnly: true })];
    const q = asAsk(run(anim(items, { ownerOnlyModels: 'ask' }, { project: { id: 'p1', name: 'P', briefCompletedAt: T0, settings: { defaultAnimationModel: 'Veo 3' } } }))).question;
    expect(q.options.find((o) => o.id === 'replace')?.label).toBe('להחליף ל-Veo 3');
  });

  it('"I will fix and upload" on stuck shots: those takes wait for his upload, the same question is not asked again', () => {
    const items = [item(1), item(2, { status: 'ready', qa: 'fail', qaNote: 'יד' })];
    const stuck = (decisions: AutopilotDecision[] = [], actions: ActionRow[] = []) =>
      snap({ policyPatch: { trust: 3, shotRetries: 1 }, animation: { gate: false, items }, sound: { musicOn: true, music: { mediaId: 'mu', status: 'ready' }, musicFailed: '', sfx: [], gate: false }, actions: [act('sound.sfx:1'), act('animation.redo:r1', { shotIds: ['s2'] }), ...actions], decisions });
    const q = asAsk(run(stuck()));
    expect(q.question.key.startsWith('animation:stuck:')).toBe(true);
    expect(q.effects.manual).toEqual([{ do: 'mark', data: { ownerFix: 'animation', mediaIds: ['m2'] } }]);
    const after = asAsk(run(stuck([answered(q.question.key, 'manual')], [act('ans:x:0', { ownerFix: 'animation', mediaIds: ['m2'] })])));
    expect(after.question.key.startsWith('manual:animation:')).toBe(true);
  });
});

const base = snap;
describe('decide: bridge-offline job wait names the worker', () => {
  it('a queued ChatGPT job that waits for the bridge waits on worker gpt (so the engine can alert)', () => {
    const job = { id: 'j1', type: 'script.generate', status: 'queued', lastError: 'ממתין ל-ChatGPT: הגשר לא מחובר' };
    const sc = { versions: [], check: () => check('pass'), changesNote: () => '', failNotes: () => '' };
    const snap = (o: Over) => base({ concept: { text: 'רעיון מהאפיון', options: [], belowBar: false }, actions: [act('flight:1')], ...o });
    const first = D(snap({ script: sc, jobs: [job] }));
    expect(first, JSON.stringify(first)).toMatchObject({ type: 'wait', for: 'job', worker: 'gpt' });
    expect(D(snap({ script: sc, jobs: [{ ...job, lastError: 'ממתין ל-Claude Code' }] }))).toMatchObject({ type: 'wait', worker: 'claude' });
    const plain = D(snap({ script: sc, jobs: [{ ...job, status: 'running', lastError: null }] }));
    expect(plain.type).toBe('wait');
    expect((plain as { worker?: string }).worker).toBeUndefined();
  });
});

describe('decide B: storyboard fix never auto-sent for a shot whose frame is approved', () => {
  const issue = (o: Partial<QualityIssue>): QualityIssue => ({ severity: 'fail', issue: 'בעיה', fix: 'תיקון', ...o }) as QualityIssue;
  const board = (issues: QualityIssue[], approvedFrames: string[]) => ({
    board: { id: 'b1', status: 'draft' },
    shots: [1, 2, 3].map((n) => ({ id: `s${n}`, number: n })),
    matchesScript: true,
    scriptId: 'v1',
    reopened: false,
    fixing: [],
    hasMedia: true,
    artifact: 'a1',
    report: { verdict: 'fail', summary: '', issues },
    ownerNotes: [],
    approvedFrames,
  });
  const notDone = { images: { gate: false, items: [] }, animation: { gate: false, items: [] } };

  it('fail on a shot with an approved frame → untimed question, keep recommended; fix carries approved', () => {
    const d = asAsk(run(snap({ ...notDone, policyPatch: { trust: 3 }, storyboard: board([issue({ shotId: 's1', shotNumber: 1, issue: 'הידיים של הקמע' })], ['s1']) })));
    expect(d.question.key.startsWith('storyboard:approvedfix:')).toBe(true);
    expect(d.question.timed).toBe(false);
    expect(d.question.recommended).toBe('keep');
    expect((d.question as { deadline?: unknown }).deadline ?? null).toBeNull();
    expect(d.effects.fix).toEqual([{ do: 'storyboard.fix', items: [{ shotId: 's1', note: 'הידיים של הקמע ← תיקון' }], approved: true }]);
    expect(d.effects.keep).toEqual([]);
  });
  it('mixed: other shots are fixed automatically only after the owner answered about the held one', () => {
    const issues = [issue({ shotId: 's1', shotNumber: 1 }), issue({ shotId: 's2', shotNumber: 2 })];
    const q = asAsk(run(snap({ ...notDone, policyPatch: { trust: 3 }, storyboard: board(issues, ['s1']) })));
    const d = asDo(run(snap({ ...notDone, policyPatch: { trust: 3 }, storyboard: board(issues, ['s1']), decisions: [answered(q.question.key, 'keep')] })));
    expect(d.key).toBe('storyboard.fix:r1');
    expect(d.action).toMatchObject({ do: 'storyboard.fix', items: [{ shotId: 's2' }] });
    expect((d.action as { items: Array<{ shotId: string }> }).items.map((i) => i.shotId)).not.toContain('s1');
  });
  it('kept and nothing else left → approves like a pass (trust 3)', () => {
    const issues = [issue({ shotId: 's1', shotNumber: 1 })];
    const q = asAsk(run(snap({ ...notDone, policyPatch: { trust: 3 }, storyboard: board(issues, ['s1']) })));
    const d = asDo(run(snap({ ...notDone, policyPatch: { trust: 3 }, storyboard: board(issues, ['s1']), decisions: [answered(q.question.key, 'keep')] })));
    expect(d.action).toEqual({ do: 'storyboard.approve' });
  });
  it('no decision ever contains an automatic storyboard.fix for an approved-frame shot', () => {
    for (const trust of [1, 2, 3] as const) {
      const d = run(snap({ ...notDone, policyPatch: { trust }, storyboard: board([issue({ shotId: 's3', shotNumber: 3 })], ['s3']) }));
      if (d.type === 'do') expect(d.action.do).not.toBe('storyboard.fix');
    }
  });
});

describe('decide A: realism pass', () => {
  const rr = (verdict: 'keep' | 'upgrade' | 'redo', decision: 'keep' | 'upgrade' | 'redo' | null = null) => ({ verdict, severity: verdict === 'keep' ? 2 : 7, issues: verdict === 'keep' ? [] : ['עור שעווה'], proposal: verdict === 'keep' ? '' : 'אור רך מהחלון', decision });
  const images = (items: StageItem[], gate = true) => ({ images: { gate, items } });
  const on = { realismPass: true, trust: 3 as const };

  it('off by default: approved images stay done, no realism task', () => {
    expect(defaultPolicy().realismPass).toBe(false);
    expect(run(snap())).toMatchObject({ type: 'done' });
  });
  it('on: approved frames without a check → one agent task of kind realism (not an approval)', () => {
    const d = asDo(run(snap({ policyPatch: on })));
    expect(d.key).toBe('images.realism:1');
    expect(d.action).toMatchObject({ do: 'agent', kind: 'realism', stage: 'images', shotIds: ['s1', 's2', 's3'] });
  });
  it('waits while the realism task runs', () => {
    const tasks = [{ id: 't1', kind: 'realism', stage: 'images', active: true, mine: true, status: 'running', result: '' }] as unknown as TaskLite[];
    expect(run(snap({ policyPatch: on, tasks }))).toMatchObject({ type: 'wait', for: 'worker' });
  });
  it('all checked → one untimed owner question with per-shot picks and pause', () => {
    const its = [item(1, { realism: rr('keep') }), item(2, { realism: rr('upgrade') }), item(3, { realism: rr('redo') })];
    const d = asAsk(run(snap({ policyPatch: on, ...images(its) })));
    expect(d.question.key.startsWith('images:realism:')).toBe(true);
    expect(d.question.timed).toBe(false);
    expect(d.question.options.map((o) => o.id)).toEqual(['apply', 'keep', 'pause']);
    expect(d.question.shots?.map((x) => [x.shotId, x.pick])).toEqual([
      ['s1', 'keep'],
      ['s2', 'upgrade'],
      ['s3', 'redo'],
    ]);
    expect(d.question.shotPicks?.map((p) => p.id)).toEqual(['upgrade', 'redo', 'keep']);
    expect(d.effects.apply?.[0]).toMatchObject({ do: 'realism.apply', items: [{ shotId: 's1', verdict: 'keep' }, { shotId: 's2', verdict: 'upgrade' }, { shotId: 's3', verdict: 'redo' }] });
    expect(d.effects.keep?.[0]).toMatchObject({ do: 'realism.apply', all: 'keep' });
  });
  it('decided shots are not asked again', () => {
    const its = [item(1, { realism: rr('keep', 'keep') }), item(2, { realism: rr('upgrade', 'keep') }), item(3, { realism: rr('keep', 'keep') })];
    expect(run(snap({ policyPatch: on, ...images(its) }))).toMatchObject({ type: 'done' });
  });
  it('a new take made from the pick gets normal QA (no second realism check)', () => {
    const its = [item(1, { realism: rr('keep', 'keep') }), item(2, { mediaId: 'm2b', status: 'ready', qa: null, realism: null, realismFollowup: true }), item(3, { realism: rr('keep', 'keep') })];
    const d = asDo(run(snap({ policyPatch: on, ...images(its, false), animation: { gate: false, items: [] } })));
    expect(d.action).toMatchObject({ do: 'agent', kind: 'qa', stage: 'images' });
  });
  it('then the images stop is untimed while realismPass is on, even when the stop was dropped and animation is free', () => {
    const its = [item(1, { status: 'ready', realism: rr('keep', 'keep') }), item(2, { status: 'ready', realismFollowup: true }), item(3, { status: 'ready', realism: rr('keep', 'keep') })];
    const d = asAsk(run(snap({ policyPatch: { ...on, route: 'unlimited' }, ...images(its, false), animation: { gate: false, items: [] } })));
    expect(d.question.stop).toBe('images');
    expect(d.question.timed).toBe(false);
    expect((d.question as { deadline?: unknown }).deadline ?? null).toBeNull();
  });
});

describe('decide C: lipsync step', () => {
  const li = (n: number, o: Partial<LipsyncItem> = {}): LipsyncItem => ({
    shotId: `s${n}`,
    number: n,
    face: true,
    frameOk: true,
    segment: { mediaId: `seg${n}`, status: 'ready', voTake: 'vo1' },
    mediaId: null,
    status: null,
    qa: null,
    qaNote: '',
    manual: false,
    ...o,
  });
  const voice = { needed: true, configured: true, hasVoice: true, textKey: 'tk', hasScript: true, takes: [take('vo1', { approved: true })], best: null };
  const base = (items: LipsyncItem[], o: Over = {}, policyPatch: Partial<AutopilotPolicy> = {}) =>
    snap({ voice, lipsync: { items }, budget: { cap: 1000, spent: 0, left: 1000, daily: 0, today: 0 }, policyPatch: { trust: 3, capCredits: 1000, ...policyPatch }, ...o });
  const step = (s: Snap) => stepOf(s, 'lipsync');

  it('no lipsync shots → skipped, film is done', () => {
    expect(run(snap())).toMatchObject({ type: 'done' });
  });
  it('WALK order: lipsync comes right after animation', () => {
    const keys = decide(snap()).trace.map((t) => t.key);
    expect(keys.indexOf('lipsync')).toBe(keys.indexOf('animation') + 1);
  });
  it('missing segments → cuts them from the film take', () => {
    const d = asDo(run(base([li(1, { segment: null }), li(2, { segment: { mediaId: 'x', status: 'ready', voTake: 'old' } })])));
    expect(d.action).toEqual({ do: 'lipsync.segments', voMediaId: 'vo1', shotIds: ['s1', 's2'] });
  });
  it('unknown price (lipsyncCredits 0) → untimed payment question with ceilings shown, never a run', () => {
    const d = asAsk(run(base([li(1), li(2)])));
    expect(d.question.type).toBe('payment');
    expect(d.question.key.startsWith('pay:lipsync:price:')).toBe(true);
    expect(d.question.timed).toBe(false);
    expect(d.effects.c50).toEqual([{ do: 'policy.set', patch: { lipsyncCredits: 50 } }]);
    expect(d.question.options.find((o) => o.id === 'c50')?.label).toContain('$');
  });
  it('price above maxJobCredits → pay question', () => {
    const d = asAsk(run(base([li(1)], {}, { lipsyncCredits: 150, maxJobCredits: 100 })));
    expect(d.question.key.startsWith('pay:lipsync:job:')).toBe(true);
    expect(d.question.type).toBe('payment');
  });
  it('cap too small → pay question, no run', () => {
    const d = asAsk(run(base([li(1), li(2)], { budget: { cap: 20, spent: 0, left: 20, daily: 0, today: 0 } }, { lipsyncCredits: 50, capCredits: 20 })));
    expect(d.question.type).toBe('payment');
  });
  it('pilot first: one shot only', () => {
    const d = asDo(run(base([li(1), li(2), li(3)], {}, { lipsyncCredits: 50 })));
    expect(d.key).toBe('lipsync.run:1');
    expect(d.action).toEqual({ do: 'hf', stage: 'lipsync', scope: 'pilot', shotIds: ['s1'], track: ['s1'] });
  });
  it('pilot still generating → does not start a second shot', () => {
    const d = run(base([li(1, { mediaId: 'l1', status: 'generating' }), li(2), li(3)], {}, { lipsyncCredits: 50 }));
    expect(d.type).not.toBe('do');
  });
  it('pilot ready → agent QA at stage lipsync', () => {
    const d = asDo(run(base([li(1, { mediaId: 'l1', status: 'ready' }), li(2), li(3)], {}, { lipsyncCredits: 50 })));
    expect(d.action).toMatchObject({ do: 'agent', kind: 'qa', stage: 'lipsync', shotIds: ['s1'] });
  });
  it('pilot passed → untimed owner stop before the rest', () => {
    const its = [li(1, { mediaId: 'l1', status: 'ready', qa: 'pass' }), li(2), li(3)];
    const d = asAsk(run(base(its, {}, { lipsyncCredits: 50 })));
    expect(d.question.key.startsWith('lipsync:pilot:l1:')).toBe(true);
    expect(d.question.timed).toBe(false);
    const after = asDo(run(base(its, { decisions: [answered(d.question.key, 'continue')] }, { lipsyncCredits: 50 })));
    expect(after.action).toMatchObject({ do: 'hf', stage: 'lipsync', scope: 'all', shotIds: ['s2', 's3'] });
  });
  it('QA fail → redo with the finding', () => {
    const d = asDo(run(base([li(1, { mediaId: 'l1', status: 'ready', qa: 'fail', qaNote: 'הפה לא זז עם המילים' })], {}, { lipsyncCredits: 50 })));
    expect(d.key).toBe('lipsync.redo:r1');
    expect(d.action).toMatchObject({ do: 'media.redo', items: [{ mediaId: 'l1', shotId: 's1', note: 'הפה לא זז עם המילים' }] });
  });
  it('all passed → media.accept, then done', () => {
    const d = asDo(run(base([li(1, { mediaId: 'l1', status: 'ready', qa: 'pass' })], {}, { lipsyncCredits: 50 })));
    expect(d.action).toEqual({ do: 'media.accept', mediaIds: ['l1'] });
    expect(step(base([li(1, { mediaId: 'l1', status: 'approved', qa: 'pass' })], {}, { lipsyncCredits: 50 })).status).toBe('done');
  });
  it('owner chose skip on the price question → the step is skipped', () => {
    const its = [li(1)];
    const q = asAsk(run(base(its)));
    expect(step(base(its, { decisions: [answered(q.question.key, 'skip')] })).status).toBe('skipped');
  });
});

describe('decide: review fixes for A and C', () => {
  const rr = (verdict: 'keep' | 'upgrade' | 'redo') => ({ verdict, severity: 7, issues: ['עור שעווה'], proposal: 'אור רך מהחלון', decision: null });
  const on = { realismPass: true, trust: 3 as const };
  const li = (n: number, o: Partial<LipsyncItem> = {}): LipsyncItem => ({
    shotId: `s${n}`,
    number: n,
    face: true,
    frameOk: true,
    segment: { mediaId: `seg${n}`, status: 'ready', voTake: 'vo1' },
    mediaId: null,
    status: null,
    qa: null,
    qaNote: '',
    manual: false,
    ...o,
  });
  const voice = { needed: true, configured: true, hasVoice: true, textKey: 'tk', hasScript: true, takes: [take('vo1', { approved: true })], best: null };
  const lip = (items: LipsyncItem[], o: Over = {}, policyPatch: Partial<AutopilotPolicy> = {}) =>
    snap({ voice, lipsync: { items }, budget: { cap: 1000, spent: 0, left: 1000, daily: 0, today: 0 }, policyPatch: { trust: 3, capCredits: 1000, ...policyPatch }, ...o });

  it('realism question says a shot that already has animation will be re-animated', () => {
    const its = [item(1, { realism: rr('upgrade') }), item(2, { realism: rr('redo') }), item(3, { realism: rr('keep') })];
    const anim = { gate: true, items: [item(1, { mediaId: 'c1', status: 'approved' }), missingItem(2), missingItem(3)] };
    const d = asAsk(run(snap({ policyPatch: on, images: { gate: true, items: its }, animation: anim })));
    expect(d.question.text).toContain('לשוטים 1 כבר יש הנפשה');
    expect(d.question.shots?.find((x) => x.shotId === 's1')?.detail).toContain('תיווצר מחדש');
    expect(d.question.shots?.find((x) => x.shotId === 's2')?.detail ?? '').not.toContain('תיווצר מחדש');
  });

  it('lipsync: the real price above the per-shot ceiling → untimed payment question with that price, not another run', () => {
    const its = [li(1), li(2)];
    const d = asAsk(run(lip(its, { lipsync: { items: its, price: 61.5 } }, { lipsyncCredits: 50 })));
    expect(d.question.type).toBe('payment');
    expect(d.question.timed).toBe(false);
    expect(d.question.key.startsWith('pay:lipsync:real:62:')).toBe(true);
    expect(d.question.options.map((o) => o.id)).toEqual(['raise', 'skip', 'pause']);
    expect(d.question.options[0]!.label).toContain('$');
    expect(d.effects.raise).toEqual([{ do: 'policy.set', patch: { lipsyncCredits: 62 } }]);
    // הבעלים אישר: התקרה לשוט מכסה את המחיר, ויוצאים לפיילוט
    const after = asDo(run(lip(its, { lipsync: { items: its, price: 61.5 } }, { lipsyncCredits: 62 })));
    expect(after.action).toMatchObject({ do: 'hf', stage: 'lipsync', scope: 'pilot' });
    // "בלי ליפסינק" מדלג על השלב
    expect(stepOf(lip(its, { lipsync: { items: its, price: 61.5 }, decisions: [answered(d.question.key, 'skip')] }, { lipsyncCredits: 50 }), 'lipsync').status).toBe('skipped');
  });

  it('lipsync: a new VO take is not re-cut while a lipsync run is still going', () => {
    const its = [li(1, { segment: { mediaId: 'x', status: 'ready', voTake: 'old' } })];
    const hf = [{ id: 'h1', stage: 'lipsync', scope: 'all', status: 'running', active: true, total: 1, done: 0, credits: 50, error: '', requestedAt: at(10), mine: true }];
    expect(run(lip(its, { hf }, { lipsyncCredits: 50 }))).toMatchObject({ type: 'wait', for: 'worker' });
    expect(asDo(run(lip(its, {}, { lipsyncCredits: 50 }))).action).toMatchObject({ do: 'lipsync.segments' });
  });

  it('animation payment question names the lipsync shots whose clip will be replaced', () => {
    const anim = { gate: false, items: [missingItem(1, { face: true }), missingItem(2)] };
    const sound = { musicOn: true, music: { mediaId: 'mu', status: 'ready' }, musicFailed: '', sfx: [], gate: false };
    const d = asAsk(run(snap({ policyPatch: { trust: 3 }, animation: anim, sound, actions: [act('sound.sfx:1')], lipsync: { items: [li(1)] } })));
    expect(d.question.type).toBe('payment');
    expect(d.question.text).toContain('שוטים 1 מסומנים לליפסינק');
  });
});
