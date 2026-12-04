import { qaFixNote, qaReportSchema } from '@apos/shared';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { listJobs, listScripts } from '../src/db/repo.js';
import { drain } from '../src/jobs/worker.js';
import * as cmd from '../src/workflow/commands.js';
import { makeCtx, projectWithBrief } from './helpers.js';

describe('"סבב תיקון לפי ה-QA" — a stuck script moves on in one click', () => {
  it('builds the note from what the QA left open, without duplicates', () => {
    const qa = qaReportSchema.parse({
      total: 74,
      critical: ['ההוק חוזר על המסתורין בלי לפתח אותו'],
      unsupportedClaims: ['הנהגים הכי טובים בעיר'],
      fixes: ['להפוך את סצנות 2–3 לרגע של החלטה', 'ההוק חוזר על המסתורין בלי לפתח אותו'],
    });
    const note = qaFixNote(qa);
    expect(note).toContain('74/100');
    expect(note.match(/ההוק חוזר/g)).toHaveLength(1);
    expect(note).toContain('טענה לא מבוססת');
    expect(note).toContain('• להפוך את סצנות 2–3');
    expect(qaFixNote(qaReportSchema.parse({ total: 90, passed: true }))).toBe('');
  });

  it('sends a ChatGPT revise with the QA note, and does not learn it as the owner\'s feedback', async () => {
    const ctx = makeCtx();
    const p = projectWithBrief(ctx);
    cmd.completeBrief(ctx, p.id);
    await drain(ctx);
    const v1 = listScripts(ctx.db, p.id)[0];
    const app = await buildApp(ctx);
    // בלי דוח QA — אין מה לתקן
    expect((await app.inject({ method: 'POST', url: `/api/scripts/${v1.id}/improve`, payload: { fromQa: true } })).statusCode).toBe(409);

    const content = structuredClone(v1.content);
    content.qa = qaReportSchema.parse({ total: 70, needsOwner: true, rounds: 3, critical: ['פעולות ההכנה בסצנה 2 גנריות'], fixes: ['רגע ניהולי קונקרטי בסצנה 2'] });
    ctx.db.prepare('UPDATE script_versions SET content = ? WHERE id = ?').run(JSON.stringify(content), v1.id);
    const feedbackBefore = ctx.db.prepare('SELECT COUNT(*) AS n FROM feedback').get() as { n: number };

    const r = await app.inject({ method: 'POST', url: `/api/scripts/${v1.id}/improve`, payload: { fromQa: true, by: 'claude', note: 'מתעלמים ממני' } });
    expect(r.statusCode).toBe(200);
    const job = listJobs(ctx.db, p.id).find((j) => j.type === 'script.revise')!;
    expect(job.payload).toMatchObject({ baseVersionId: v1.id, improveBy: 'openai' });
    expect(String(job.payload.feedback)).toContain('רגע ניהולי קונקרטי בסצנה 2');
    expect(String(job.payload.feedback)).not.toContain('מתעלמים ממני');
    expect(ctx.db.prepare('SELECT COUNT(*) AS n FROM feedback').get()).toEqual(feedbackBefore);
    await app.close();
  });
});
