/**
 * החלטות A, B, C של הבעלים: מעבר ריאליזם, תיקון סטורי בורד לשוט עם תמונה מאושרת, וליפסינק (Intone).
 * בלי רשת ובלי קריאה בתשלום: הכל מול מסד בזיכרון, והעובד של היגספילד לא רץ כאן.
 */
import {
  defaultPolicy,
  INTONE_ASPECTS,
  intoneAspect,
  isLockedQuestion,
  isShotPick,
  parseSilences,
  policyLoosened,
  segmentBounds,
  shotSpeechSpans,
  speechNeighbors,
  suggestLipsync,
} from '@apos/shared';
import { describe, expect, it } from 'vitest';
import { autoCtx, GateError } from '../src/context.js';
import { currentStoryboard, getMedia, getShot, listScripts, listShots, getStoryboard } from '../src/db/repo.js';
import { drain } from '../src/jobs/worker.js';
import * as agent from '../src/services/agent-tasks.js';
import { execute, ownerOnlyEffects, ownerOnlyPatch } from '../src/services/autopilot/actions.js';
import { getRun } from '../src/services/autopilot/store.js';
import { editInputs } from '../src/services/edit-inputs.js';
import { guardSpend, reportHfItem, rowFamily } from '../src/services/hf-ledger.js';
import * as hf from '../src/services/hf-runs.js';
import * as cmd from '../src/workflow/commands.js';
import * as prod from '../src/workflow/production.js';
import { makeCtx, projectWithBrief, sampleMedia } from './helpers.js';

type T = ReturnType<typeof makeCtx>;
const png = () => sampleMedia().png;
const wav = () => Buffer.from('RIFF0000WAVEfmt test');

/** הפקה עם סטורי בורד מאושר (3 שוטים ומעלה), היגספילד */
async function ready(ctx: T, settings: Record<string, unknown> = {}) {
  const p = projectWithBrief(ctx);
  cmd.updateProject(ctx, p.id, { settings: { generator: 'higgsfield', hfRoute: 'unlimited', imageModel: 'nano-banana-pro', ...settings } as never });
  cmd.completeBrief(ctx, p.id);
  await drain(ctx);
  const v = listScripts(ctx.db, p.id)[0];
  cmd.approveScriptInternal(ctx, v.id);
  cmd.recordClientApproval(ctx, v.id, { approvedBy: 'לקוח' });
  await drain(ctx);
  for (const s of listShots(ctx.db, currentStoryboard(ctx.db, p.id)!.id))
    cmd.updateShot(ctx, s.id, {
      character: s.number === 1 ? 'mascot' : '',
      imagePrompt: `Mascot scene number ${s.number}`,
      animationPrompt: `slow push in ${s.number}`,
      action: s.number === 1 ? 'the mascot talks to camera' : 'product',
      shotType: s.number === 1 ? 'medium close-up' : 'wide',
      animationModel: 'Kling 3.0',
      durationSec: 4,
    });
  for (const s of listShots(ctx.db, currentStoryboard(ctx.db, p.id)!.id)) cmd.setShotApproval(ctx, s.id, 'approved');
  cmd.approveStoryboard(ctx, p.id);
  return { pid: p.id, shots: listShots(ctx.db, currentStoryboard(ctx.db, p.id)!.id) };
}

const frame = (ctx: T, pid: string, shotId: string) => prod.addExternalMedia(ctx, pid, { kind: 'frame', shotId, data: png(), mime: 'image/png', filename: 'f.png', source: 'higgsfield-unlimited' });

let seq = 0;
function autopilot(ctx: T, pid: string, policy: Record<string, unknown> = {}) {
  const id = `abc-${++seq}`;
  const at = ctx.now().toISOString();
  ctx.db
    .prepare("INSERT INTO autopilot_runs (id, project_id, status, step, policy, started_at, updated_at) VALUES (?, ?, 'running', 'images', ?, ?, ?)")
    .run(id, pid, JSON.stringify({ ...defaultPolicy(), route: 'credits', capCredits: 1000, ...policy }), at, at);
  return { id, auto: autoCtx(ctx, id), run: () => getRun(ctx, id)! };
}

function gate(fn: () => unknown) {
  try {
    fn();
  } catch (e) {
    if (e instanceof GateError) return { status: e.statusCode, message: e.message, ...(e.data ?? {}) } as Record<string, unknown> & { status: number; message: string };
    throw e;
  }
  throw new Error('הפעולה הצליחה, ציפינו לשגיאה');
}
type Ans = NonNullable<Parameters<typeof execute>[5]>['answer'];
const ownerAnswer = (o: Record<string, unknown> = {}) => ({ by: 'owner' as const, decisionKey: 'k', chosen: 'apply', note: '', chips: [], shots: [], ...o }) as unknown as Ans;

/* ---------------- חישובים טהורים ---------------- */

describe('C: lipsync pure helpers (shared)', () => {
  it('parseSilences reads ffmpeg silencedetect and closes a trailing silence at the file length', () => {
    const err = ['[silencedetect @ 0x1] silence_start: 0', '[silencedetect @ 0x1] silence_end: 0.42 | silence_duration: 0.42', 'silence_start: 2.5', 'silence_end: 2.9 | silence_duration: 0.4', 'silence_start: 5.1'].join('\n');
    expect(parseSilences(err, 6)).toEqual([
      [0, 0.42],
      [2.5, 2.9],
      [5.1, 6],
    ]);
    expect(parseSilences(err, null)).toEqual([
      [0, 0.42],
      [2.5, 2.9],
    ]);
  });
  it('segmentBounds cuts only inside silence, never inside a word', () => {
    const silences: Array<[number, number]> = [
      [0, 0.42],
      [2.5, 2.9],
      [5.1, 6],
    ];
    expect(segmentBounds([0.45, 2.48], silences, 6)).toEqual({ from: 0.3, to: 2.62 });
    // אין שקט ליד הסוף: לא חותכים
    expect(segmentBounds([3, 3.6], silences, 6)).toEqual({ error: 'no_silence_after' });
    // אין שקט לפני ההתחלה
    expect(segmentBounds([3.5, 5.05], [[5.1, 6]], 6)).toEqual({ error: 'no_silence_before' });
    // תחילת הקובץ וסופו נחשבים שקט
    expect(segmentBounds([0.05, 5.95], [], 6)).toEqual({ from: 0, to: 6 });
    expect(segmentBounds([2, 2], silences, 6)).toEqual({ error: 'empty' });
  });
  it('shotSpeechSpans finds each shot line by word timings; a repeated line reuses the span; a missing line is null', () => {
    const words = [
      { text: 'hello', start: 0.5, end: 0.8 },
      { text: 'there', start: 0.85, end: 1.2 },
      { text: 'come', start: 2.9, end: 3.1 },
      { text: 'visit', start: 3.15, end: 3.5 },
      { text: 'today', start: 3.55, end: 4 },
    ];
    expect(shotSpeechSpans(['hello there', 'hello there', 'come visit today', 'something else entirely'], words)).toEqual([[0.5, 1.2], [0.5, 1.2], [2.9, 4], null]);
  });
  it('intoneAspect keeps allowed ratios and maps others to the nearest', () => {
    for (const a of INTONE_ASPECTS) expect(intoneAspect(a)).toBe(a);
    expect(intoneAspect('4:5')).toBe('3:4');
    expect(intoneAspect('2.39:1')).toBe('21:9');
    expect(intoneAspect('junk')).toBe('9:16');
  });
  it('suggestLipsync: a talking on-screen character with a line', () => {
    expect(suggestLipsync({ character: 'mascot', action: 'the mascot talks to camera', shotType: 'medium close-up', composition: '', narration: 'hello' } as never)).toBe(true);
    expect(suggestLipsync({ character: 'mascot', action: 'the mascot talks to camera', shotType: 'medium close-up', composition: '', narration: '' } as never)).toBe(false);
    expect(suggestLipsync({ character: '', action: 'product on a table', shotType: 'wide', composition: '', narration: 'hello' } as never)).toBe(false);
  });
  it('policy: realismPass off by default, lipsyncCredits 0; turning them up is a loosening', () => {
    const p = defaultPolicy();
    expect([p.realismPass, p.lipsyncCredits]).toEqual([false, 0]);
    expect(policyLoosened(p, { ...p, realismPass: true })).toContain('realismPass');
    expect(policyLoosened(p, { ...p, lipsyncCredits: 50 })).toContain('lipsyncCredits');
    expect(isShotPick('upgrade')).toBe(true);
    expect(isShotPick('approve')).toBe(false);
  });
});

/* ---------------- הרשאות ---------------- */

describe('owner-only: realism and lipsync money', () => {
  it('policy patches and effects', () => {
    expect(ownerOnlyPatch({ realismPass: true })).toBe(true);
    expect(ownerOnlyPatch({ realismPass: false })).toBe(false);
    expect(ownerOnlyPatch({ lipsyncCredits: 50 })).toBe(true);
    expect(ownerOnlyEffects([{ do: 'realism.apply', items: [] }])).toBe(true);
    expect(ownerOnlyEffects([{ do: 'storyboard.fix', items: [], approved: true }])).toBe(true);
    expect(ownerOnlyEffects([{ do: 'storyboard.fix', items: [] }])).toBe(false);
  });
});

/* ---------------- B ---------------- */

describe('B: storyboard.fix on a shot with an approved frame', () => {
  it('the autopilot alone is refused (approved_frame); an owner answer with approved goes through', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    const f = frame(ctx, pid, shots[0].id);
    prod.setItemApproval(ctx, f.id, true);
    // ממצא בסטורי בורד מגיע כשהלוח פתוח לעריכה; התמונה המאושרת נשארת
    cmd.reopenStoryboard(ctx, pid);
    const ap = autopilot(ctx, pid);
    const items = [{ shotId: shots[0].id, note: 'the mascot hands look wrong' }];
    expect(gate(() => execute(ctx, ap.run(), { do: 'storyboard.fix', items }, 'storyboard.fix:r1', null))).toMatchObject({ status: 409, code: 'approved_frame', shotIds: [shots[0].id] });
    // approved בלי תשובה של הבעלים — עדיין לא
    expect(gate(() => execute(ctx, ap.run(), { do: 'storyboard.fix', items, approved: true }, 'storyboard.fix:r1', null)).code).toBe('approved_frame');
    expect(gate(() => execute(ctx, ap.run(), { do: 'storyboard.fix', items, approved: true }, 'x', null, { answer: ownerAnswer({ by: 'operator' }) as never })).code).toBe('approved_frame');
    const r = execute(ctx, ap.run(), { do: 'storyboard.fix', items, approved: true }, 'x', null, { answer: ownerAnswer({ chosen: 'fix' }) });
    expect(r).toMatchObject({ shotIds: [shots[0].id] });
  });
  it('a shot without an approved frame is fixed automatically as before', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    frame(ctx, pid, shots[1].id); // מוכנה, לא מאושרת
    cmd.reopenStoryboard(ctx, pid);
    const ap = autopilot(ctx, pid);
    const r = execute(ctx, ap.run(), { do: 'storyboard.fix', items: [{ shotId: shots[1].id, note: 'wider' }] }, 'storyboard.fix:r1', null);
    expect(r).toMatchObject({ shotIds: [shots[1].id] });
  });
});

/* ---------------- A ---------------- */

describe('A: realism pass', () => {
  it('agent writes a realism verdict but never approves; decision only through the owner', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    const f = frame(ctx, pid, shots[0].id);
    expect(gate(() => prod.setMediaRealism(ctx, f.id, { verdict: 'approve' })).status).toBe(400);
    expect(gate(() => prod.setMediaRealism(ctx, f.id, { decision: 'keep' })).status).toBe(400); // אין בדיקה עדיין
    const r = prod.setMediaRealism(ctx, f.id, { verdict: 'upgrade', severity: 14, issues: ['waxy fur', 'fake bokeh'], proposal: 'soft window light, real fur texture' });
    expect(r).toMatchObject({ verdict: 'upgrade', severity: 10, issues: ['waxy fur', 'fake bokeh'] });
    const m = getMedia(ctx.db, f.id)!;
    expect(m.status).toBe('ready');
    expect(prod.realismOf(m)).toMatchObject({ verdict: 'upgrade' });
    expect(prod.realismOf(m)?.decision ?? null).toBeNull();
  });

  it('HTTP: the realism route strips decision', async () => {
    const { buildApp } = await import('../src/app.js');
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    const f = frame(ctx, pid, shots[0].id);
    const app = await buildApp(ctx);
    const res = await app.inject({ method: 'POST', url: `/api/media/${f.id}/realism`, payload: { verdict: 'keep', severity: 1, issues: [], proposal: '', decision: 'redo' } });
    expect(res.statusCode, res.body).toBe(200);
    expect(prod.realismOf(getMedia(ctx.db, f.id)!)).toMatchObject({ verdict: 'keep' });
    expect(prod.realismOf(getMedia(ctx.db, f.id)!)?.decision ?? null).toBeNull();
    await app.close();
  });

  it('agent task kind realism: refused with nothing to check; with approved frames it targets them and the prompt carries the checklist', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    expect(gate(() => agent.requestAgentTask(ctx, pid, { kind: 'realism' })).status).toBe(409);
    for (const s of shots) prod.setItemApproval(ctx, frame(ctx, pid, s.id).id, true);
    const t = agent.requestAgentTask(ctx, pid, { kind: 'realism' });
    expect(t).toMatchObject({ kind: 'realism', stage: 'images' });
    const next = agent.nextTask(ctx, 'pc')!;
    expect(next.prompt).toContain('/realism');
    expect(next.prompt.toLowerCase()).toContain('finger');
    expect(next.prompt.toLowerCase()).toContain('letter by letter');
  });

  it('realism.apply: only the owner; keep marks, upgrade/redo send the take back with the previous take as first reference', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    const all = shots.map((s) => frame(ctx, pid, s.id));
    for (const f of all) prod.setItemApproval(ctx, f.id, true);
    const fs3 = all.slice(0, 3);
    prod.approveStage(ctx, pid, 'images');
    prod.setMediaRealism(ctx, fs3[0].id, { verdict: 'keep', severity: 1 });
    prod.setMediaRealism(ctx, fs3[1].id, { verdict: 'upgrade', severity: 6, issues: ['plastic look'], proposal: 'match the window light' });
    prod.setMediaRealism(ctx, fs3[2].id, { verdict: 'redo', severity: 9, issues: ['six fingers'], proposal: 'new take, five fingers' });
    const ap = autopilot(ctx, pid, { realismPass: true });
    const items = fs3.map((f, k) => ({ shotId: shots[k].id, mediaId: f.id, number: shots[k].number, verdict: (['keep', 'upgrade', 'redo'] as const)[k], proposal: `p${k}` }));
    expect(gate(() => execute(ctx, ap.run(), { do: 'realism.apply', items }, 'images.redo:ans:1', null)).status).toBe(403);
    expect(gate(() => execute(ctx, ap.run(), { do: 'realism.apply', items }, 'images.redo:ans:1', null, { answer: ownerAnswer({ by: 'operator' }) as never })).status).toBe(403);
    // הבעלים הפך את הבחירה של שוט 3 ל"להשאיר"; בחירה לא חוקית נזרקת והשוט נשאר עם ההמלצה
    const r = execute(ctx, ap.run(), { do: 'realism.apply', items }, 'images.redo:ans:1', null, {
      answer: ownerAnswer({ shots: [{ shotId: shots[2].id, note: '', pick: 'keep' }, { shotId: shots[1].id, note: 'keep the mascot pose', pick: 'bogus' }] }),
    });
    expect(r).toEqual({ realismShots: [shots[1].id], kept: [shots[0].id, shots[2].id] });
    expect(prod.realismOf(getMedia(ctx.db, fs3[0].id)!)?.decision).toBe('keep');
    expect(prod.realismOf(getMedia(ctx.db, fs3[2].id)!)?.decision).toBe('keep');
    expect(getMedia(ctx.db, fs3[2].id)!.status).toBe('approved');
    const up = getMedia(ctx.db, fs3[1].id)!;
    expect(up.status).toBe('rejected');
    expect(prod.realismOf(up)?.decision).toBe('upgrade');
    expect(up.note).toContain('p1');
    expect(up.note).toContain('keep the mascot pose');
    // הטייק הבא נבנה מהטייק הקודם כרפרנס ראשון (עריכה, לא מאפס)
    hf.requestHfRun(ap.auto, pid, 'images', 'all', { shotIds: [shots[1].id] });
    const next = hf.nextHfRun(ctx, 'pc')!;
    expect(next.items).toHaveLength(1);
    expect(next.items[0].references[0]).toBe(`/api/media/${fs3[1].id}/file`);
  });

  it('"keep all" overrides every pick', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    const f = frame(ctx, pid, shots[0].id);
    prod.setItemApproval(ctx, f.id, true);
    prod.setMediaRealism(ctx, f.id, { verdict: 'redo', severity: 9 });
    const ap = autopilot(ctx, pid, { realismPass: true });
    const r = execute(ctx, ap.run(), { do: 'realism.apply', items: [{ shotId: shots[0].id, mediaId: f.id, number: 1, verdict: 'redo', proposal: '' }], all: 'keep' }, 'k', null, {
      answer: ownerAnswer({ chosen: 'keep', shots: [{ shotId: shots[0].id, note: '', pick: 'redo' }] }),
    });
    expect(r).toEqual({ realismShots: [], kept: [shots[0].id] });
    expect(getMedia(ctx.db, f.id)!.status).toBe('approved');
  });
});

describe('answer to an open question after the owner deleted one of its takes', () => {
  it('media.accept skips the deleted take and accepts the rest (no 404 that rolls back the answer)', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    const a = frame(ctx, pid, shots[0].id);
    const b = frame(ctx, pid, shots[1].id);
    prod.deleteMedia(ctx, b.id);
    const ap = autopilot(ctx, pid);
    const r = execute(ctx, ap.run(), { do: 'media.accept', mediaIds: [a.id, b.id] }, 'k', null, { answer: ownerAnswer({ chosen: 'accept' }) });
    expect(r).toEqual({ mediaIds: [a.id] });
    expect((getMedia(ctx.db, a.id)!.params.qa as { verdict?: string }).verdict).toBe('pass');
  });
});

/* ---------------- C ---------------- */

describe('C: lipsync flag on the storyboard', () => {
  it('can be toggled on an approved board without resetting approval; superseded boards refuse', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    const s = cmd.setShotLipsync(ctx, shots[0].id, true);
    expect(s.lipsync).toBe(true);
    expect(s.approval).toBe('approved');
    expect(getStoryboard(ctx.db, currentStoryboard(ctx.db, pid)!.id)!.status).toBe('approved');
    expect(gate(() => cmd.setShotLipsync(ctx, shots[0].id, 'yes' as never)).status).toBe(409);
    // בעריכה של טיוטה: שינוי ליפסינק לא מחזיר את השוט לבדיקה
    cmd.reopenStoryboard(ctx, pid);
    const cur = listShots(ctx.db, currentStoryboard(ctx.db, pid)!.id)[0];
    const after = cmd.updateShot(ctx, cur.id, { lipsync: false });
    expect([after.lipsync, after.approval]).toEqual([false, cur.approval]);
  });
});

/** שוט 1 מסומן לליפסינק, עם תמונה מאושרת וקטע קריינות */
async function lipsyncReady(ctx: T, policy: Record<string, unknown> = {}, settings: Record<string, unknown> = {}) {
  const r = await ready(ctx, settings);
  cmd.setShotLipsync(ctx, r.shots[0].id, true);
  for (const s of r.shots) prod.setItemApproval(ctx, frame(ctx, r.pid, s.id).id, true);
  const seg = prod.addExternalMedia(ctx, r.pid, { kind: 'vo_segment', shotId: r.shots[0].id, data: wav(), mime: 'audio/wav', filename: 'vo-shot-1.wav', source: 'vo-segment', extra: { voTake: 'vo1', from: 0.3, to: 2.6, speech: [0.12, 2.18] } } as never);
  const ap = autopilot(ctx, r.pid, policy);
  return { ...r, seg, ap };
}

describe('C: lipsync hf run (Intone) and money guards', () => {
  it('only from the autopilot; a manual click is refused', async () => {
    const ctx = makeCtx();
    const { pid } = await lipsyncReady(ctx, { lipsyncCredits: 40 });
    expect(gate(() => hf.requestHfRun(ctx, pid, 'lipsync', 'all')).status).toBe(409);
  });

  it('unknown price (lipsyncCredits 0) never runs: guard refuses', async () => {
    const ctx = makeCtx();
    const { pid, ap } = await lipsyncReady(ctx, { lipsyncCredits: 0, route: 'unlimited' });
    expect(gate(() => hf.requestHfRun(ap.auto, pid, 'lipsync', 'all')).code).toBe('route');
    ctx.db.prepare('UPDATE autopilot_runs SET policy = ? WHERE id = ?').run(JSON.stringify({ ...defaultPolicy(), route: 'credits', capCredits: 1000, lipsyncCredits: 0 }), ap.id);
    expect(gate(() => hf.requestHfRun(ap.auto, pid, 'lipsync', 'all')).code).toBe('job');
  });

  it('builds the Intone job: approved frame as character and location, the segment as audio, 1080p, project aspect; family other', async () => {
    const ctx = makeCtx();
    const { pid, shots, seg, ap } = await lipsyncReady(ctx, { lipsyncCredits: 40, route: 'unlimited' });
    const r = hf.requestHfRun(ap.auto, pid, 'lipsync', 'pilot');
    expect(r).toMatchObject({ total: 1, credits: 40, autopilotRun: ap.id });
    const next = hf.nextHfRun(ctx, 'pc')!;
    const it0 = next.items[0] as unknown as Record<string, unknown>;
    const f = prod.latestMedia(ctx, pid).latest.get(`frame:${shots[0].id}`)!;
    expect(it0).toMatchObject({
      shotId: shots[0].id,
      kind: 'lipsync',
      job: 'intone',
      params: { resolution: '1080p', aspect_ratio: '9:16' },
      audio: [`/api/media/${seg.id}/file`],
      characterImages: [`/api/media/${f.id}/file`],
      locationImage: `/api/media/${f.id}/file`,
      startImage: null,
    });
    // אנלימיטד + lipsyncCredits: הליפסינק יוצא בקרדיטים, אבל עם יתרה מוגבלת
    expect(next.run.capLeft).toBeGreaterThan(0);
    expect(next.run.maxJobCredits).toBe(defaultPolicy().maxJobCredits);
    expect(rowFamily({ model: 'intone', kind: 'lipsync' } as never)).toBe('other');
  });

  it('above the cap / the job ceiling: refused like any other spend', async () => {
    const ctx = makeCtx();
    const { pid, ap } = await lipsyncReady(ctx, { lipsyncCredits: 40, capCredits: 30 });
    expect(gate(() => hf.requestHfRun(ap.auto, pid, 'lipsync', 'all')).code).toBe('cap');
    const { pid: p2, ap: ap2 } = await lipsyncReady(makeCtx(), { lipsyncCredits: 150, maxJobCredits: 100 });
    void p2;
    void ap2;
    expect(gate(() => guardSpend(ap.auto, pid, { items: [{ est: 150, model: 'intone' }], what: 'ליפסינק', lipsync: true })).code).toMatch(/cap|job/);
  });

  it('the real price above the approved ceiling is refused before create (lipsync_price)', async () => {
    const ctx = makeCtx();
    const { pid, ap } = await lipsyncReady(ctx, { lipsyncCredits: 40 });
    const run = hf.requestHfRun(ap.auto, pid, 'lipsync', 'all');
    const next = hf.nextHfRun(ctx, 'pc')!;
    const intent = (credits: number) => reportHfItem(ctx, run.id, next.items[0].id, { status: 'unknown', intent: true, claim: next.run.requeued, credits });
    expect(gate(() => intent(41))).toMatchObject({ code: 'lipsync_price' });
    expect(intent(38).item.status).toBe('unknown');
  });
});

describe('C: edit inputs', () => {
  it('a usable lipsync clip replaces the animation clip and is dialogue (VO muted under it)', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await lipsyncReady(ctx, { lipsyncCredits: 40 });
    const before = editInputs(ctx, pid).input.shots.find((x) => x.id === shots[0].id);
    const lip = prod.addExternalMedia(ctx, pid, { kind: 'lipsync', shotId: shots[0].id, data: png(), mime: 'video/mp4', filename: 'l.mp4', source: 'higgsfield-credits' });
    prod.setItemApproval(ctx, lip.id, true);
    const after = editInputs(ctx, pid).input.shots.find((x) => x.id === shots[0].id)!;
    expect(after.src).toBe(`media:${lip.id}`);
    expect(after.dialogue).toBe(true);
    expect(after.speech).toEqual([0.12, 2.18]);
    expect(before?.src ?? '').not.toBe(`media:${lip.id}`);
    // שוט בלי סימון ליפסינק לא מושפע
    expect(editInputs(ctx, pid).input.shots.find((x) => x.id === shots[1].id)?.dialogue ?? false).toBe(false);
    void getShot;
  });
});

describe('A: engine answer with per-shot picks', () => {
  it('owner answer runs realism.apply under an images.redo:ans key, keeps valid picks only; an operator is refused', async () => {
    const { answerQuestion } = await import('../src/services/autopilot/engine.js');
    const { actionRows, insertDecision, updateRun } = await import('../src/services/autopilot/store.js');
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    const fr = shots.map((s) => frame(ctx, pid, s.id));
    for (const f of fr) prod.setItemApproval(ctx, f.id, true);
    prod.setMediaRealism(ctx, fr[0].id, { verdict: 'redo', severity: 8, proposal: 'new take' });
    const ap = autopilot(ctx, pid, { realismPass: true });
    const run = ap.run();
    const q = {
      key: 'images:realism:abc:1',
      type: 'choice' as const,
      step: 'images' as const,
      stop: null,
      title: 'realism',
      text: '',
      options: [
        { id: 'apply', label: 'apply' },
        { id: 'pause', label: 'pause' },
      ],
      recommended: 'apply',
      why: '',
      cost: null,
      allowNote: true,
      chips: [],
      items: [],
      link: '',
      deadline: null,
      shots: [{ shotId: shots[0].id, number: 1, pick: 'redo' as const }],
      shotPicks: [{ id: 'keep' as const, label: 'להשאיר' }],
    };
    insertDecision(ctx, run, q as never, 'images');
    const effects = { apply: [{ do: 'realism.apply', items: [{ shotId: shots[0].id, mediaId: fr[0].id, number: 1, verdict: 'redo', proposal: 'new take' }] }], pause: [] };
    updateRun(ctx, run.id, { status: 'waiting', waitingFor: 'owner', question: q as never, state: { ...run.state, effects: effects as never } });
    expect(() => answerQuestion(ctx, pid, { key: q.key, chosen: 'apply', by: 'operator' })).toThrow(/רק הבעלים/);
    answerQuestion(ctx, pid, { key: q.key, chosen: 'apply', by: 'owner', shots: [{ shotId: shots[0].id, note: '', pick: 'keep' }, { shotId: shots[1].id, note: '', pick: 'nope' as never }] } as never);
    const row = actionRows(ctx, run.id).find((r) => r.key.startsWith('images.redo:ans:'))!;
    expect(row).toBeTruthy();
    expect(row.data).toMatchObject({ realismShots: [], kept: [shots[0].id] });
    expect(getMedia(ctx.db, fr[0].id)!.status).toBe('approved');
  });
});

describe('C: vo.segment cuts the shot line from the film take, only in silence', () => {
  const haveFfmpeg = !!sampleMedia().mp4;
  it.skipIf(!haveFfmpeg)('cuts shot 1 between the silences, stores vo_segment with the take id and speech; a line not in the take fails clearly', async () => {
    const { execFileSync } = await import('node:child_process');
    const os = await import('node:os');
    const path = await import('node:path');
    const fs = await import('node:fs');
    const { voSegmentHandler } = await import('../src/services/lipsync.js');
    const ctx = makeCtx();
    const p = projectWithBrief(ctx);
    cmd.updateProject(ctx, p.id, { settings: { generator: 'higgsfield', hfRoute: 'unlimited' } as never });
    cmd.completeBrief(ctx, p.id);
    await drain(ctx);
    const v = listScripts(ctx.db, p.id)[0];
    cmd.approveScriptInternal(ctx, v.id);
    cmd.recordClientApproval(ctx, v.id, { approvedBy: 'לקוח' });
    await drain(ctx);
    const lines = ['hello there', 'come visit today'];
    for (const s of listShots(ctx.db, currentStoryboard(ctx.db, p.id)!.id)) cmd.updateShot(ctx, s.id, { narration: lines[s.number - 1] ?? `line not spoken ${s.number}` });
    for (const s of listShots(ctx.db, currentStoryboard(ctx.db, p.id)!.id)) cmd.setShotApproval(ctx, s.id, 'approved');
    cmd.approveStoryboard(ctx, p.id);
    const shots = listShots(ctx.db, currentStoryboard(ctx.db, p.id)!.id);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apos-vo-test-'));
    const file = path.join(dir, 'vo.wav');
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', "aevalsrc='if(between(t,0.5,2)+between(t,2.6,4),0.5*sin(2*PI*440*t),0)':d=4.5:s=16000", file]);
    const words = [
      { text: 'hello', start: 0.5, end: 1.0 },
      { text: 'there', start: 1.1, end: 2.0 },
      { text: 'come', start: 2.6, end: 3.0 },
      { text: 'visit', start: 3.1, end: 3.5 },
      { text: 'today', start: 3.6, end: 4.0 },
    ];
    const vo = prod.addExternalMedia(ctx, p.id, { kind: 'voiceover', data: fs.readFileSync(file), mime: 'audio/wav', filename: 'vo.wav', source: 'manual', extra: { words } } as never);
    fs.rmSync(dir, { recursive: true, force: true });
    // קליפ ליפסינק קודם לשוט 1 (מקול אחר): הקטע החדש פוסל אותו
    const oldLip = prod.addExternalMedia(ctx, p.id, { kind: 'lipsync', shotId: shots[0].id, data: png(), mime: 'video/mp4', filename: 'l.mp4', source: 'higgsfield-credits' });
    prod.setItemApproval(ctx, oldLip.id, true);
    const r = await voSegmentHandler.run(ctx, { projectId: p.id, payload: { voMediaId: vo.id, shotIds: [shots[0].id, shots[2].id] } } as never);
    expect(getMedia(ctx.db, oldLip.id)!.status).toBe('rejected');
    expect(r.made).toHaveLength(1);
    expect(r.failed).toEqual([{ shotId: shots[2].id, why: expect.stringContaining('לא נמצאה') }]);
    const seg = getMedia(ctx.db, r.made[0])!;
    expect(seg).toMatchObject({ kind: 'vo_segment', shotId: shots[0].id });
    const pr = seg.params as { voTake: string; from: number; to: number; speech: [number, number] };
    expect(pr.voTake).toBe(vo.id);
    expect(pr.from).toBeGreaterThanOrEqual(0.3);
    expect(pr.from).toBeLessThanOrEqual(0.5);
    expect(pr.to).toBeGreaterThanOrEqual(2.0);
    expect(pr.to).toBeLessThanOrEqual(2.6);
    expect(pr.speech[0]).toBeCloseTo(0.5 - pr.from, 2);
  });
});

/* ---------------- תיקוני סקירה ---------------- */

describe('review: segment never takes words of a neighbouring line', () => {
  it('a silence that crosses the line start is used; an earlier silence before the previous words is not', () => {
    // בין 4.0 ל-4.5 נאמרות מילים של השורה הקודמת: הקטע לא מתחיל ב-3.9
    const cut = segmentBounds([5, 7], [[3.9, 4.0], [4.5, 5.2], [7.1, 7.6]], 10);
    expect(cut).toEqual({ from: 4.88, to: 7.22 });
    // שקט שמתחיל 50ms לפני סוף המילה האחרונה (התזמון לא מדויק) — עדיין שקט נקי אחרי הדיבור
    expect(segmentBounds([5, 7], [[4.5, 5.2], [6.95, 7.6]], 10)).toEqual({ from: 4.88, to: 7.12 });
  });
  it('with neighbour words: the cut stays between the previous word end and the next word start', () => {
    const words = [
      { text: 'prev', start: 3.5, end: 4.5 },
      { text: 'mine', start: 5, end: 7 },
      { text: 'next', start: 7.3, end: 8 },
    ];
    const around = speechNeighbors([5, 7], words);
    expect(around).toEqual({ prevEnd: 4.5, nextStart: 7.3 });
    // השקט [3.9,4.0] נמצא לפני המילה הקודמת — פסול; אין שקט אחר → לא חותכים
    expect(segmentBounds([5, 7], [[3.9, 4.0], [7.05, 7.25]], 10, undefined, around)).toEqual({ error: 'no_silence_before' });
    expect(segmentBounds([5, 7], [[4.6, 4.95], [7.05, 7.25]], 10, undefined, around)).toEqual({ from: 4.83, to: 7.17 });
    // שקט אחרי שמתחיל אחרי המילה הבאה — פסול
    expect(segmentBounds([5, 7], [[4.6, 4.95], [8.1, 9]], 10, undefined, around)).toEqual({ error: 'no_silence_after' });
    // סוף הקובץ נחשב שקט רק כשאין מילה אחריו
    expect(segmentBounds([5, 7], [[4.6, 4.95]], 7.05, undefined, around)).toEqual({ error: 'no_silence_after' });
    expect(segmentBounds([5, 7], [[4.6, 4.95]], 7.05, undefined, { prevEnd: 4.5, nextStart: null })).toEqual({ from: 4.83, to: 7.05 });
  });
});

describe('review: lipsync pilot and stuck answers are owner-only', () => {
  it('isLockedQuestion covers payment, protected stops and the lipsync pilot / stuck keys', () => {
    expect(isLockedQuestion({ type: 'choice', stop: null, key: 'lipsync:pilot:m1:1' })).toBe(true);
    expect(isLockedQuestion({ type: 'choice', stop: null, key: 'lipsync:stuck:abc:1' })).toBe(true);
    expect(isLockedQuestion({ type: 'payment', stop: null, key: 'pay:x:1' })).toBe(true);
    expect(isLockedQuestion({ type: 'choice', stop: 'images', key: 'images:1' })).toBe(true);
    expect(isLockedQuestion({ type: 'choice', stop: null, key: 'images:realism:abc:1' })).toBe(false);
  });
  it('an operator answering "continue" on the pilot is refused; the owner needs explicit confirmation', async () => {
    const { answerQuestion } = await import('../src/services/autopilot/engine.js');
    const { insertDecision, updateRun } = await import('../src/services/autopilot/store.js');
    const ctx = makeCtx();
    const { pid, ap } = await lipsyncReady(ctx, { lipsyncCredits: 40 });
    const run = ap.run();
    const q = {
      key: 'lipsync:pilot:m1:1',
      type: 'choice' as const,
      step: 'lipsync' as const,
      stop: null,
      title: 'pilot',
      text: '',
      options: [
        { id: 'continue', label: 'continue' },
        { id: 'pause', label: 'pause' },
      ],
      recommended: 'continue',
      why: '',
      cost: null,
      allowNote: true,
      chips: [],
      items: [],
      link: '',
      deadline: null,
    };
    insertDecision(ctx, run, q as never, 'lipsync');
    updateRun(ctx, run.id, { status: 'waiting', waitingFor: 'owner', question: q as never, state: { ...run.state, effects: { continue: [], pause: [] } as never } });
    expect(gate(() => answerQuestion(ctx, pid, { key: q.key, chosen: 'continue', by: 'operator', ownerConfirmed: true }))).toMatchObject({ status: 403, code: 'owner_only' });
    expect(gate(() => answerQuestion(ctx, pid, { key: q.key, chosen: 'continue', by: 'owner' }))).toMatchObject({ status: 403, code: 'owner_confirm' });
    answerQuestion(ctx, pid, { key: q.key, chosen: 'continue', by: 'owner', ownerConfirmed: true });
    expect(ap.run().question).toBeNull();
  });
});

describe('review: guard B also covers the storyboard "changes" answer', () => {
  it('an operator answer with a note on an approved-frame shot, or a whole-board rebuild with approved frames, is refused; the owner is allowed', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    prod.setItemApproval(ctx, frame(ctx, pid, shots[0].id).id, true);
    frame(ctx, pid, shots[1].id); // מוכנה, לא מאושרת
    cmd.reopenStoryboard(ctx, pid);
    const ap = autopilot(ctx, pid);
    const fix = { do: 'answer.fix' as const, target: 'storyboard' as const, shots: shots.map((s) => ({ shotId: s.id, number: s.number, mediaId: null })) };
    const op = (o: Record<string, unknown>) => ownerAnswer({ by: 'operator', chosen: 'changes', ...o }) as never;
    expect(gate(() => execute(ctx, ap.run(), fix as never, 'answer:k:storyboard', null, { answer: op({ shots: [{ shotId: shots[0].id, note: 'wider' }] }) }))).toMatchObject({
      status: 403,
      code: 'approved_frame',
      shotIds: [shots[0].id],
    });
    expect(gate(() => execute(ctx, ap.run(), fix as never, 'answer:k:storyboard', null, { answer: op({ note: 'make it warmer' }) }))).toMatchObject({ status: 403, code: 'approved_frame' });
    // שוט בלי תמונה מאושרת: מותר גם לסשן
    expect(execute(ctx, ap.run(), fix as never, 'answer:k2:storyboard', null, { answer: op({ shots: [{ shotId: shots[1].id, note: 'wider' }] }) })).toMatchObject({ shotIds: [shots[1].id] });
    expect(execute(ctx, ap.run(), fix as never, 'answer:k3:storyboard', null, { answer: ownerAnswer({ chosen: 'changes', shots: [{ shotId: shots[0].id, note: 'wider' }] }) })).toMatchObject({
      shotIds: [shots[0].id],
    });
  });
});

describe('review: realism decisions stick, and a replaced frame is re-animated', () => {
  it('a second verdict after the owner decided is refused and the decision stays', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await ready(ctx);
    const f = frame(ctx, pid, shots[0].id);
    prod.setMediaRealism(ctx, f.id, { verdict: 'upgrade', severity: 6 });
    prod.setMediaRealism(ctx, f.id, { decision: 'keep' });
    expect(gate(() => prod.setMediaRealism(ctx, f.id, { verdict: 'redo', severity: 9 }))).toMatchObject({ status: 409, code: 'decided' });
    expect(prod.realismOf(getMedia(ctx.db, f.id)!)).toMatchObject({ verdict: 'upgrade', decision: 'keep' });
  });
  it('upgrade on a shot with an approved clip and lipsync clip: both are rejected and the animation gate reopens', async () => {
    const ctx = makeCtx();
    const { pid, shots, ap } = await lipsyncReady(ctx, { lipsyncCredits: 40, realismPass: true });
    prod.approveStage(ctx, pid, 'images');
    const clip = prod.addExternalMedia(ctx, pid, { kind: 'clip', shotId: shots[0].id, data: png(), mime: 'video/mp4', filename: 'c.mp4', source: 'higgsfield-credits' });
    prod.setItemApproval(ctx, clip.id, true);
    const other = prod.addExternalMedia(ctx, pid, { kind: 'clip', shotId: shots[1].id, data: png(), mime: 'video/mp4', filename: 'c2.mp4', source: 'higgsfield-credits' });
    prod.setItemApproval(ctx, other.id, true);
    const lipClip = prod.addExternalMedia(ctx, pid, { kind: 'lipsync', shotId: shots[0].id, data: png(), mime: 'video/mp4', filename: 'l.mp4', source: 'higgsfield-credits' });
    prod.setItemApproval(ctx, lipClip.id, true);
    // שלב ההנפשה מאושר (בפועל אחרי שכל הקליפים אושרו)
    ctx.db
      .prepare("INSERT INTO stage_gates (project_id, stage, started_at, approved_at, approved_by) VALUES (?, 'animation', ?, ?, 'owner') ON CONFLICT(project_id, stage) DO UPDATE SET approved_at = excluded.approved_at")
      .run(pid, ctx.now().toISOString(), ctx.now().toISOString());
    const f = prod.latestMedia(ctx, pid).latest.get(`frame:${shots[0].id}`)!;
    prod.setMediaRealism(ctx, f.id, { verdict: 'upgrade', severity: 6, proposal: 'real fur texture' });
    const r = execute(ctx, ap.run(), { do: 'realism.apply', items: [{ shotId: shots[0].id, mediaId: f.id, number: 1, verdict: 'upgrade', proposal: 'real fur texture' }] }, 'images.redo:ans:1', null, {
      answer: ownerAnswer(),
    });
    expect(r).toMatchObject({ realismShots: [shots[0].id], reanimate: [shots[0].id] });
    expect(getMedia(ctx.db, clip.id)!.status).toBe('rejected');
    expect(getMedia(ctx.db, clip.id)!.note).toBe('');
    expect(getMedia(ctx.db, lipClip.id)!.status).toBe('rejected');
    expect(getMedia(ctx.db, other.id)!.status).toBe('approved');
    const row = ctx.db.prepare("SELECT approved_at FROM stage_gates WHERE project_id = ? AND stage = 'animation'").get(pid) as { approved_at: string | null };
    expect(row.approved_at).toBeNull();

  });
});

describe('review: lipsync clip from an older VO segment', () => {
  it('edit inputs ignore a lipsync clip made before the current segment', async () => {
    const ctx = makeCtx();
    const { pid, shots } = await lipsyncReady(ctx, { lipsyncCredits: 40 });
    const lip = prod.addExternalMedia(ctx, pid, { kind: 'lipsync', shotId: shots[0].id, data: png(), mime: 'video/mp4', filename: 'l.mp4', source: 'higgsfield-credits' });
    prod.setItemApproval(ctx, lip.id, true);
    expect(editInputs(ctx, pid).input.shots.find((x) => x.id === shots[0].id)?.src).toBe(`media:${lip.id}`);
    ctx.advance(60);
    prod.addExternalMedia(ctx, pid, { kind: 'vo_segment', shotId: shots[0].id, data: wav(), mime: 'audio/wav', filename: 'vo-shot-1b.wav', source: 'vo-segment', extra: { voTake: 'vo2', from: 0.2, to: 2.4, speech: [0.1, 2.1] } } as never);
    const after = editInputs(ctx, pid).input.shots.find((x) => x.id === shots[0].id);
    expect(after?.src ?? '').not.toBe(`media:${lip.id}`);
  });
});

describe('review: Intone price above the per-shot ceiling is kept for the owner question', () => {
  it('the refused price is stored on the item and the snapshot shows it once the run ended', async () => {
    const { buildSnap } = await import('../src/services/autopilot/snapshot.js');
    const ctx = makeCtx();
    const { pid, ap } = await lipsyncReady(ctx, { lipsyncCredits: 40 });
    const run = hf.requestHfRun(ap.auto, pid, 'lipsync', 'all');
    const next = hf.nextHfRun(ctx, 'pc')!;
    expect(gate(() => reportHfItem(ctx, run.id, next.items[0].id, { status: 'unknown', intent: true, claim: next.run.requeued, credits: 61.5 }))).toMatchObject({ code: 'lipsync_price' });
    // העובד מדווח שהפריט לא נוצר; המחיר נשאר רשום
    reportHfItem(ctx, run.id, next.items[0].id, { status: 'failed', error: 'refused: price' });
    expect(buildSnap(ctx, ap.run()).lipsync.price ?? null).toBeNull(); // ההרצה עוד פעילה
    hf.cancelHfRun(ctx, run.id);
    expect(buildSnap(ctx, ap.run()).lipsync.price).toBe(61.5);
  });
});
