import { afterEach, describe, expect, it } from 'vitest';
import { OpenAITextProvider } from '../src/providers/openai.js';
import { bridge } from '../src/services/bridge.js';
import { cachedSteps, clearJobSteps, runInJob } from '../src/services/step-cache.js';
import { enqueueJob } from '../src/workflow/queue.js';
import { makeCtx, projectWithBrief } from './helpers.js';

const cfg = { apiKey: '', model: 'gpt-test', baseUrl: 'https://api.example/v1', timeoutMs: 5000 };

/** עובד גשר מזויף: עונה על כל בקשה שמגיעה, וסופר כמה הגיעו */
function fakeWorker(answer: (name: string) => string) {
  let calls = 0;
  let stop = false;
  const loop = (async () => {
    while (!stop) {
      const req = await bridge.next('test-worker', 50);
      if (!req) continue;
      calls++;
      bridge.answer(req.id, { text: answer(req.name) });
    }
  })();
  return { calls: () => calls, stop: async () => ((stop = true), await loop) };
}

afterEach(() => {
  bridge.mode = 'fallback';
  bridge.lastSeen = 0;
});

function jobFor(ctx: ReturnType<typeof makeCtx>) {
  const p = projectWithBrief(ctx);
  return enqueueJob(ctx, { projectId: p.id, type: 'script.generate', idempotencyKey: `t-${p.id}`, actor: 'test' }).job;
}

describe('ניסיון חוזר ממשיך מהשלב שנפל', () => {
  it('ניסיון שני של אותה משימה לא שולח שוב שלבים שכבר נענו', async () => {
    const ctx = makeCtx();
    const job = jobFor(ctx);
    bridge.mode = 'always';
    bridge.lastSeen = Date.now();
    const w = fakeWorker((name) => (name === 'step2' ? 'FAIL' : `{"v":"${name}"}`));
    const p = new OpenAITextProvider(cfg);
    // ניסיון 1: שלב 1 מצליח, שלב 2 "נופל" (התשובה לא מה שציפינו → הקוד זורק)
    await expect(
      runInJob(ctx.db, job.id, async () => {
        await p.json('step1', { type: 'object' }, 'S', 'U1');
        const r = await p.text('S', 'U2');
        if (r.text !== 'OK') throw new Error('נפל באמצע');
      }),
    ).rejects.toThrow('נפל באמצע');
    expect(w.calls()).toBe(2);
    expect(cachedSteps(ctx.db, job.id)).toBe(2);
    // ניסיון 2: שלב 1 מגיע מהמטמון — רק שלב 3 החדש נשלח
    const before = w.calls();
    await runInJob(ctx.db, job.id, async () => {
      const a = await p.json<{ v: string }>('step1', { type: 'object' }, 'S', 'U1');
      expect(a.data.v).toBe('step1');
      await p.json('step3', { type: 'object' }, 'S', 'U3');
    });
    expect(w.calls() - before).toBe(1);
    await w.stop();
  });

  it('משימה אחרת (״כתוב שוב״) לא מקבלת תשובות שמורות של משימה קודמת', async () => {
    const ctx = makeCtx();
    const a = jobFor(ctx);
    const b = jobFor(ctx);
    bridge.mode = 'always';
    bridge.lastSeen = Date.now();
    const w = fakeWorker(() => '{"v":1}');
    const p = new OpenAITextProvider(cfg);
    await runInJob(ctx.db, a.id, () => p.json('x', { type: 'object' }, 'S', 'U'));
    await runInJob(ctx.db, b.id, () => p.json('x', { type: 'object' }, 'S', 'U'));
    expect(w.calls()).toBe(2);
    clearJobSteps(ctx.db, a.id);
    expect(cachedSteps(ctx.db, a.id)).toBe(0);
    expect(cachedSteps(ctx.db, b.id)).toBe(1);
    await w.stop();
  });

  it('מחוץ למשימה — אין מטמון', async () => {
    bridge.mode = 'always';
    bridge.lastSeen = Date.now();
    const w = fakeWorker(() => '{"v":1}');
    const p = new OpenAITextProvider(cfg);
    await p.json('x', { type: 'object' }, 'S', 'U');
    await p.json('x', { type: 'object' }, 'S', 'U');
    expect(w.calls()).toBe(2);
    await w.stop();
  });
});
