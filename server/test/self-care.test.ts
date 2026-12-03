import { describe, expect, it } from 'vitest';
import { listJobs } from '../src/db/repo.js';
import { recoverStuckJobs, runOnce } from '../src/jobs/worker.js';
import { ProviderError } from '../src/providers/types.js';
import { AnthropicTextProvider } from '../src/providers/anthropic.js';
import { closeOldAttention, guessProject, needsOwner } from '../src/services/attention.js';
import { morningLines, sendMorningBrief } from '../src/services/morning.js';
import { claudeBridge } from '../src/services/bridge.js';
import * as cmd from '../src/workflow/commands.js';
import { makeCtx, projectWithBrief, type TestCtx } from './helpers.js';

const due = (ctx: TestCtx) => ctx.db.prepare("UPDATE jobs SET run_after = '2000-01-01T00:00:00.000Z' WHERE status = 'queued'").run();
const job = (ctx: TestCtx, id: string) => listJobs(ctx.db, id, 10).find((j) => j.type === 'script.generate')!;

describe('תיקון עצמי של משימות', () => {
  it('תקלה רגעית בגשר: חוזרת לתור לבד, מספר מוגבל, ואז נכשלת ומגיעה לאוהד', async () => {
    const ctx = makeCtx();
    const p = projectWithBrief(ctx);
    let calls = 0;
    (ctx.fake as any).generateScript = async () => {
      calls++;
      throw new ProviderError('Chrome לא ענה', true, 'bridge_error');
    };
    cmd.completeBrief(ctx, p.id);
    for (let i = 0; i < 3; i++) {
      await runOnce(ctx);
      due(ctx);
    }
    expect(job(ctx, p.id).status).toBe('queued');
    for (let i = 0; i < 10; i++) {
      await runOnce(ctx);
      due(ctx);
    }
    expect(job(ctx, p.id).status).toBe('failed');
    expect(calls).toBe(6); // 3 ניסיונות + 3 תיקונים עצמיים
  });

  it('מתאוששת מתקלה רגעית ומסיימת', async () => {
    const ctx = makeCtx();
    const p = projectWithBrief(ctx);
    for (let i = 0; i < 3; i++) ctx.fake.failWith.push(new ProviderError('HTTP 502', true, 'bridge_error'));
    cmd.completeBrief(ctx, p.id);
    for (let i = 0; i < 4; i++) {
      await runOnce(ctx);
      due(ctx);
    }
    expect(job(ctx, p.id).status).toBe('succeeded');
  });

  it('פריסה באמצע הריצה לא שורפת ניסיון', async () => {
    const ctx = makeCtx();
    const p = projectWithBrief(ctx);
    cmd.completeBrief(ctx, p.id);
    for (let i = 0; i < 3; i++) {
      ctx.db.prepare("UPDATE jobs SET status = 'running', attempts = attempts + 1").run();
      recoverStuckJobs(ctx, { all: true });
      expect(job(ctx, p.id).status).toBe('queued');
      expect(job(ctx, p.id).attempts).toBe(0);
    }
    due(ctx);
    await runOnce(ctx);
    expect(job(ctx, p.id).status).toBe('succeeded');
  });

  it('אין קרדיט ב-API של Claude והגשר עוד לא נראה: מחכים, לא נכשלים', async () => {
    const prev = { mode: claudeBridge.mode, seen: claudeBridge.lastSeen };
    claudeBridge.mode = 'fallback';
    claudeBridge.lastSeen = 0;
    const prov = new AnthropicTextProvider({ apiKey: 'x', model: 'm' } as any) as any;
    prov.callApi = async () => {
      throw new ProviderError('אין קרדיט', false, 'insufficient_quota');
    };
    await expect(prov.call('s', 'u', undefined, null)).rejects.toMatchObject({ code: 'bridge_offline' });
    claudeBridge.mode = 'off';
    await expect(prov.call('s', 'u', undefined, null)).rejects.toMatchObject({ code: 'insufficient_quota' });
    claudeBridge.mode = prev.mode;
    claudeBridge.lastSeen = prev.seen;
  });
});

describe('"מחכה לך" חכם', () => {
  it('משייך לפי שם הלקוח רק כשיש פרויקט פעיל אחד', () => {
    const ctx = makeCtx();
    const a = cmd.createProject(ctx, { name: 'HOLLO — מודעות', clientName: 'HOLLO' });
    cmd.createProject(ctx, { name: 'WantedJob — א', clientName: 'WantedJob' });
    cmd.createProject(ctx, { name: 'WantedJob — ב', clientName: 'WantedJob' });
    const s = cmd.createProject(ctx, { name: 'סופיה — תדמית', clientName: 'סופיה' });
    expect(guessProject(ctx, 'לבחור מוזיקה ל-M02 של HOLLO: A או B')).toBe(a.id);
    expect(guessProject(ctx, 'לאשר את הכיתוב בסופיה')).toBe(s.id);
    expect(guessProject(ctx, 'לסגור CapCut בשביל WantedJob')).toBeNull();
    expect(guessProject(ctx, 'לחבר את כונן D')).toBeNull();
    // שיוך משוער לא סוגר הודעה אחרת על אותו לקוח
    needsOwner(ctx, { text: 'לבחור מוזיקה ל-HOLLO' });
    needsOwner(ctx, { text: 'לבחור קול ל-HOLLO' });
    expect(ctx.db.prepare('SELECT COUNT(*) n FROM notifications WHERE project_id = ? AND read_at IS NULL').get(a.id)).toEqual({ n: 2 });
  });

  it('סוגר ישנות, משאיר חדשות, ומודיע מה נסגר', () => {
    const ctx = makeCtx();
    needsOwner(ctx, { text: 'ישנה בלי פרויקט' });
    ctx.advance(3 * 86400);
    needsOwner(ctx, { text: 'חדשה בלי פרויקט' });
    ctx.advance(1.5 * 86400);
    expect(closeOldAttention(ctx)).toBe(1);
    expect(closeOldAttention(ctx)).toBe(0);
    const open = ctx.db.prepare("SELECT body FROM notifications WHERE dedupe_key LIKE 'attention:%' AND read_at IS NULL").all();
    expect(open).toEqual([{ body: 'חדשה בלי פרויקט' }]);
    const told = ctx.db.prepare("SELECT body FROM notifications WHERE dedupe_key LIKE 'attention-closed:%'").get() as { body: string };
    expect(told.body).toContain('ישנה בלי פרויקט');
  });
});

describe('סיכום בוקר', () => {
  it('נשלח פעם אחת ביום, בשעה הנכונה ולא בשבת, עם מועדים ואישורים', async () => {
    const ctx = makeCtx();
    const p = projectWithBrief(ctx);
    cmd.updateBrief(ctx, p.id, { dueDate: '2026-01-02' });
    cmd.completeBrief(ctx, p.id);
    await runOnce(ctx);
    ctx.clock.t = Date.parse('2026-01-01T06:00:00Z'); // 08:00 בישראל
    expect(sendMorningBrief(ctx)).toBe(false);
    ctx.clock.t = Date.parse('2026-01-01T06:40:00Z'); // 08:40
    expect(morningLines(ctx).join('\n')).toContain('המועד מחר');
    expect(morningLines(ctx).join('\n')).toContain('מחכים לאישור שלך (1)');
    expect(sendMorningBrief(ctx)).toBe(true);
    expect(sendMorningBrief(ctx)).toBe(false);
    ctx.clock.t = Date.parse('2026-01-03T06:40:00Z'); // שבת
    expect(sendMorningBrief(ctx)).toBe(false);
    ctx.clock.t = Date.parse('2026-01-04T06:40:00Z');
    expect(morningLines(ctx).join('\n')).toContain('עבר המועד (1)');
    expect(sendMorningBrief(ctx)).toBe(true);
  });
});
