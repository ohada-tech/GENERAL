import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { currentStoryboard, getAssetRow, listScripts, listShots } from '../src/db/repo.js';
import { drain } from '../src/jobs/worker.js';
import { MAYBE_CHARGED } from '../src/providers/elevenlabs.js';
import { ProviderError } from '../src/providers/types.js';
import { putDoc } from '../src/services/dna.js';
import { bannedBy, cleanPicks, requestSfx, sfxHandler, sfxPlanInfo, soundEffects, soundNotes } from '../src/services/sfx.js';
import * as cmd from '../src/workflow/commands.js';
import { makeCtx, projectWithBrief } from './helpers.js';

type Ctx = ReturnType<typeof makeCtx>;

/** ElevenLabs מזויף: סופר קריאות, ואפשר להכשיל אפקט לפי מילה בתיאור */
function withSfx(ctx: Ctx) {
  const f = { calls: [] as Array<{ prompt: string; seconds: number }>, fail: new Map<string, Error>() };
  (ctx.providers as any).voice = {
    isConfigured: () => true,
    soundEffect: async (prompt: string, seconds: number) => {
      f.calls.push({ prompt, seconds });
      for (const [word, err] of f.fail) if (prompt.includes(word)) throw err;
      return Buffer.from(`ID3 sfx ${prompt.slice(0, 10)}`);
    },
  };
  return f;
}

/** מודל מזויף שמחזיר תוכנית אפקטים */
function withModel(ctx: Ctx, effects: unknown) {
  const calls: string[] = [];
  (ctx.fake as any).json = async (name: string, _s: object, system: string, user: string) => {
    calls.push(`${system}\n${user}`);
    if (name !== 'sfx_plan') throw new Error('unexpected');
    return { data: { effects } };
  };
  return calls;
}

/** תסריט מאושר → סטורי בורד מאושר */
async function approvedBoard(ctx: Ctx) {
  const p = projectWithBrief(ctx);
  cmd.completeBrief(ctx, p.id);
  await drain(ctx);
  const v = listScripts(ctx.db, p.id)[0]!;
  cmd.approveScriptInternal(ctx, v.id);
  cmd.recordClientApproval(ctx, v.id, { approvedBy: 'לקוח' });
  await drain(ctx);
  const sb = currentStoryboard(ctx.db, p.id)!;
  ctx.db.prepare("UPDATE storyboards SET status = 'approved' WHERE id = ?").run(sb.id);
  const shots = listShots(ctx.db, sb.id);
  // אורך ידוע לכל שוט, לבדיקת המיקום בתוכו
  for (const s of shots) ctx.db.prepare("UPDATE shots SET fields = json_set(fields, '$.durationSec', 3) WHERE id = ?").run(s.id);
  return { p, sb, shots: listShots(ctx.db, sb.id) };
}

const effect = (shotNumber: number, prompt: string, extra: Record<string, unknown> = {}) => ({ shotNumber, label: prompt.slice(0, 20), prompt, seconds: 2, offsetSec: 0.5, why: 'seen in shot', ...extra });

describe('sfx taste and parsing', () => {
  it('drops whooshes, beeps and music by default, keeps them only when allowed', () => {
    const none = { transition: false, ui: false, music: false };
    expect(bannedBy('soft whoosh on the cut', none)).toBe('transition');
    expect(bannedBy('phone notification ding', none)).toBe('ui');
    expect(bannedBy('upbeat music sting', none)).toBe('music');
    expect(bannedBy('ceramic cup set down on a wooden table', none)).toBeNull();
    // שלילה אינה בקשה לצליל
    expect(bannedBy('footsteps on gravel, no music, without whoosh', none)).toBeNull();
    expect(bannedBy('soft whoosh on the cut', { ...none, transition: true })).toBeNull();
  });

  it('reads explicit sound notes from shot and script text', () => {
    expect(soundNotes('Slow push-in. SFX: door closes softly. Camera: static')).toEqual(['door closes softly']);
    expect(soundNotes('סאונד: דלת נסגרת בעדינות')).toEqual(['דלת נסגרת בעדינות']);
    expect(soundNotes('no sound notes here')).toEqual([]);
  });

  it('cleans model output: real shot, clamps, English prompt, no duplicates, at most 8', () => {
    const shots = [1, 2, 3].map((n) => ({ id: `s${n}`, number: n, durationSec: 3 }) as any);
    const raw = [
      effect(1, 'footsteps on a wooden floor', { seconds: 40, offsetSec: 99 }),
      effect(1, 'footsteps on a wooden floor, closer'),
      effect(9, 'door creak'),
      effect(2, 'דלת נסגרת'),
      ...Array.from({ length: 10 }, (_, i) => effect(3, `fabric rustle number ${['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'][i]} near`)),
    ];
    const { picks, dropped } = cleanPicks(raw, shots, { transition: false, ui: false, music: false });
    expect(picks.length).toBe(8);
    expect(picks[0]).toMatchObject({ shotId: 's1', seconds: 6, offsetSec: 2.9 });
    expect(picks.filter((p) => p.shotId === 's1')).toHaveLength(1);
    expect(dropped.length).toBeGreaterThanOrEqual(4);
  });
});

describe('sfx.generate job', () => {
  it('plans with the model, generates each motivated effect once, and never re-plans or re-pays', async () => {
    const ctx = makeCtx();
    const f = withSfx(ctx);
    const { p, shots } = await approvedBoard(ctx);
    const last = shots.at(-1)!.number;
    const prompts = withModel(ctx, [
      effect(1, 'ceramic mug set down on a wooden desk, close'),
      effect(1, 'cinematic whoosh transition'),
      effect(last, 'phone notification ding'),
      effect(last, 'keyboard typing, light, close'),
      { shotNumber: 'x' },
      'garbage',
    ]);
    const { jobId } = requestSfx(ctx, p.id);
    expect(jobId).toBeTruthy();
    expect(requestSfx(ctx, p.id).jobId).toBe(jobId);
    await drain(ctx);
    expect(prompts[0]).toMatch(/Never: whooshes/);
    const fx = soundEffects(ctx, p.id);
    expect(fx.map((x) => x.status)).toEqual(['ready', 'ready']);
    expect(fx.map((x) => x.prompt)).toEqual(['ceramic mug set down on a wooden desk, close', 'keyboard typing, light, close']);
    expect(f.calls).toHaveLength(2);
    for (const x of fx) {
      const a = getAssetRow(ctx.db, x.assetId!)!;
      expect(a.kind).toBe('sfx');
      expect(fs.existsSync(String(a.stored_path))).toBe(true);
      expect(String(a.stored_path)).toMatch(/[\\/]sfx[\\/]/);
    }
    expect(sfxPlanInfo(ctx, p.id)?.dropped.join(' ')).toMatch(/מעבר/);
    // אותו סטורי בורד: אין משימה חדשה ואין תשלום נוסף
    expect(requestSfx(ctx, p.id).jobId).toBeNull();
    await drain(ctx);
    expect(f.calls).toHaveLength(2);
  });

  it('a failed effect does not fail the rest; a safe failure is retried on the next request, a maybe-charged one is not', async () => {
    const ctx = makeCtx();
    const f = withSfx(ctx);
    const { p } = await approvedBoard(ctx);
    withModel(ctx, [effect(1, 'glass bottle placed on marble'), effect(1, 'paper bag rustle, close'), effect(2, 'door latch clicks shut')]);
    f.fail.set('paper', new ProviderError('bad prompt', false, 'bad_request'));
    f.fail.set('latch', new ProviderError('connection dropped', false, MAYBE_CHARGED));
    requestSfx(ctx, p.id);
    await drain(ctx);
    const job = ctx.db.prepare("SELECT status FROM jobs WHERE type = 'sfx.generate'").get() as { status: string };
    expect(job.status).toBe('succeeded');
    expect(soundEffects(ctx, p.id).map((x) => x.status)).toEqual(['ready', 'failed', 'failed']);
    f.fail.clear();
    expect(requestSfx(ctx, p.id).jobId).toBeTruthy();
    await drain(ctx);
    expect(soundEffects(ctx, p.id).map((x) => x.status)).toEqual(['ready', 'ready', 'failed']);
    // הבקבוק פעם אחת, השקית פעמיים (נדחתה ואז נוצרה), הבריח פעם אחת בלבד
    expect(f.calls.map((c) => c.prompt.split(' ')[0])).toEqual(['glass', 'paper', 'door', 'paper']);
  });

  it('a rerun after a crash reuses the stored effect file instead of paying again', async () => {
    const ctx = makeCtx();
    const f = withSfx(ctx);
    const { p } = await approvedBoard(ctx);
    withModel(ctx, [effect(1, 'wooden chair scrape on tile')]);
    const { jobId } = requestSfx(ctx, p.id);
    await drain(ctx);
    const [fx] = soundEffects(ctx, p.id);
    // הרשומה חזרה ל"בתור" (קריסה בין התשלום לרישום), הקובץ נשאר בדיסק
    ctx.db.prepare("UPDATE sound_effects SET status = 'queued', asset_id = NULL WHERE id = ?").run(fx!.id);
    const job = ctx.db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId) as any;
    await sfxHandler.run(ctx, { id: job.id, projectId: p.id, type: 'sfx.generate', payload: JSON.parse(job.payload) } as any);
    expect(f.calls).toHaveLength(1);
    expect(soundEffects(ctx, p.id)[0]!.status).toBe('ready');
  });

  it('without a model only explicit English notes are used; Hebrew notes are reported, banned ones dropped', async () => {
    const ctx = makeCtx();
    const f = withSfx(ctx);
    const { p, shots } = await approvedBoard(ctx);
    const set = (id: string, animationPrompt: string) => ctx.db.prepare("UPDATE shots SET fields = json_set(fields, '$.animationPrompt', ?) WHERE id = ?").run(animationPrompt, id);
    set(shots[0]!.id, 'Slow push-in on the desk. SFX: door closes softly');
    set(shots[1]!.id, 'סאונד: דלת נסגרת');
    set(shots.at(-1)!.id, 'Logo reveal. SFX: big whoosh');
    requestSfx(ctx, p.id);
    await drain(ctx);
    expect(soundEffects(ctx, p.id).map((x) => x.label)).toEqual(['door closes softly']);
    expect(f.calls).toHaveLength(1);
    const info = sfxPlanInfo(ctx, p.id)!;
    expect(info.how).toBe('explicit');
    expect(info.dropped.join(' ')).toMatch(/דלת נסגרת/);
    expect(info.dropped.join(' ')).toMatch(/מעבר/);
  });

  it('the studio edit doc can allow transition sounds', async () => {
    const ctx = makeCtx();
    withSfx(ctx);
    const { p } = await approvedBoard(ctx);
    putDoc(ctx, 'edit', JSON.stringify({ sfx: { transitions: true } }));
    const prompts = withModel(ctx, [effect(1, 'very soft whoosh on the match cut')]);
    requestSfx(ctx, p.id);
    await drain(ctx);
    expect(prompts[0]).toMatch(/allowed by the owner/);
    expect(soundEffects(ctx, p.id).map((x) => x.status)).toEqual(['ready']);
  });

  it('no ElevenLabs: effects are marked failed and the job itself still succeeds', async () => {
    const ctx = makeCtx();
    const { p } = await approvedBoard(ctx);
    withModel(ctx, [effect(1, 'cup set down on a table')]);
    requestSfx(ctx, p.id);
    await drain(ctx);
    expect(soundEffects(ctx, p.id).map((x) => [x.status, x.error])).toEqual([['failed', expect.stringMatching(/ElevenLabs/)]]);
    expect((ctx.db.prepare("SELECT status FROM jobs WHERE type = 'sfx.generate'").get() as { status: string }).status).toBe('succeeded');
  });

  it('needs an approved storyboard, respects the policy, and a changed board means a new plan', async () => {
    const ctx = makeCtx();
    withSfx(ctx);
    const p0 = projectWithBrief(ctx);
    expect(() => requestSfx(ctx, p0.id)).toThrow(/סטורי בורד מאושר/);
    const { p, sb } = await approvedBoard(ctx);
    withModel(ctx, [effect(1, 'cup set down on a table')]);
    const first = requestSfx(ctx, p.id).jobId;
    // הסטורי בורד השתנה לפני שהמשימה רצה
    ctx.db.prepare('UPDATE storyboards SET version = version + 1 WHERE id = ?').run(sb.id);
    await drain(ctx);
    expect((ctx.db.prepare('SELECT status FROM jobs WHERE id = ?').get(first) as { status: string }).status).toBe('failed');
    expect(soundEffects(ctx, p.id)).toEqual([]);
    expect(requestSfx(ctx, p.id).jobId).toBeTruthy();
    await drain(ctx);
    expect(soundEffects(ctx, p.id)).toHaveLength(1);
    // הטייס כיבה אפקטים בהפקה הזאת
    ctx.db
      .prepare("INSERT INTO autopilot_runs (id, project_id, status, step, policy, started_at, updated_at) VALUES ('r1', ?, 'running', 'sound', ?, ?, ?)")
      .run(p.id, JSON.stringify({ sfx: false }), ctx.now().toISOString(), ctx.now().toISOString());
    expect(requestSfx(ctx, p.id).jobId).toBeNull();
  });
});
