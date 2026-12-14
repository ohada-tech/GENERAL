import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../context.js';
import { shotHistory } from '../services/shot-history.js';

/** היסטוריית התיקונים של שוט ומה רץ עליו עכשיו ברקע — לכרטיס השוט בסטורי בורד */
export function registerShotHistoryRoutes(app: FastifyInstance, ctx: Ctx) {
  app.get('/api/shots/:sid/history', async (req) => shotHistory(ctx, (req.params as { sid: string }).sid));
}
