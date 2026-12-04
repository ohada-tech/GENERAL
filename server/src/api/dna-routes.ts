/** נתיבי ה-DNA (רק בשרת): המסך, הייבוא, העריכה והלמידה */
import type { FastifyInstance } from 'fastify';
import { NotFoundError, type Ctx } from '../context.js';
import { confirmCandidate, createRule, dnaPreview, exportDna, getDoc, getRule, importDna, listDna, listEvidence, putDoc, updateRule } from '../services/dna.js';
import { addDnaFeedback, requestDnaLearn } from '../services/dna-learn.js';

/** סט הכללים המלא עם הראיות יכול לעבור את תקרת הגוף הרגילה */
const IMPORT_LIMIT = 20 * 1024 * 1024;

export function registerDnaRoutes(app: FastifyInstance, ctx: Ctx) {
  const id = (req: { params: unknown }) => (req.params as { id: string }).id;

  app.get('/api/dna', async () => listDna(ctx));
  app.get('/api/dna/export', async () => exportDna(ctx));
  app.post('/api/dna/import', { bodyLimit: IMPORT_LIMIT }, async (req) => importDna(ctx, req.body));

  app.post('/api/dna/rules', async (req) => createRule(ctx, req.body));
  app.get('/api/dna/rules/:id', async (req) => {
    const rule = getRule(ctx, id(req));
    if (!rule) throw new NotFoundError('הכלל');
    return { rule, evidence: listEvidence(ctx, rule.id) };
  });
  app.patch('/api/dna/rules/:id', async (req) => updateRule(ctx, id(req), req.body));
  app.post('/api/dna/rules/:id/confirm', async (req) => confirmCandidate(ctx, id(req)));

  app.get('/api/dna/docs/:key', async (req) => {
    const { key } = req.params as { key: string };
    return { key, content: getDoc(ctx, key) ?? '' };
  });
  app.put('/api/dna/docs/:key', async (req) => {
    const { key } = req.params as { key: string };
    return { key, content: putDoc(ctx, key, (req.body as { content?: unknown } | null)?.content) };
  });

  app.post('/api/dna/feedback', async (req) => addDnaFeedback(ctx, (req.body ?? {}) as Parameters<typeof addDnaFeedback>[1]));
  app.post('/api/dna/learn', async () => requestDnaLearn(ctx));

  /** מה ייכנס לכל שלב בפרויקט הזה: הכללים, סוגי הסרטון והתקציב */
  app.get('/api/projects/:id/dna', async (req) => dnaPreview(ctx, id(req)));
}
