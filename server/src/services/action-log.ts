/**
 * יומן פעולות: מי שינה משהו במערכת — אוהד (התחברות בדפדפן) או סשן/עובד (מפתח מפעיל).
 * בלי זה אי אפשר למדוד כמה פעמים אוהד באמת היה צריך להתערב: בפקודות עצמן כולם נרשמים בשם הבעלים.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { validBearer } from '../auth.js';
import type { Ctx } from '../context.js';
import { uid } from '../db/db.js';

/** דיווחי דופק, קריאות רקע ושמירות אוטומטיות — לא פעולה של אדם */
const NOISE = /^\/api\/(auth|agent\/:tid$|hf\/(runs|items)|edit\/:rid$|usage|push|bridge|photoedit|dev|notifications|attention$)/;
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const KEEP_DAYS = 180;

export type LogActor = 'owner' | 'operator';

export function actorOf(ctx: Ctx, req: FastifyRequest): LogActor {
  return validBearer(ctx.config, req) ? 'operator' : 'owner';
}

function projectOf(ctx: Ctx, params: Record<string, string>, route: string): string | null {
  if (route.startsWith('/api/projects/:id')) return params.id ?? null;
  const one = (sql: string, id: string | undefined) => (id ? ((ctx.db.prepare(sql).get(id) as { project_id: string } | undefined)?.project_id ?? null) : null);
  // טייק שנמחק בבקשה הזו: השורה כבר איננה כשהיומן נכתב, אבל הפרויקט שלו נשמר ב-deleted_media
  if (params.mid) return one('SELECT project_id FROM media WHERE id = ?', params.mid) ?? one('SELECT project_id FROM deleted_media WHERE id = ?', params.mid);
  if (params.vid) return one('SELECT project_id FROM script_versions WHERE id = ?', params.vid);
  if (params.sid) return one('SELECT b.project_id AS project_id FROM shots s JOIN storyboards b ON b.id = s.storyboard_id WHERE s.id = ?', params.sid) ?? one('SELECT project_id FROM storyboards WHERE id = ?', params.sid);
  return null;
}

export function registerActionLog(app: FastifyInstance, ctx: Ctx) {
  app.addHook('onResponse', async (req, reply) => {
    try {
      if (!MUTATING.has(req.method) || reply.statusCode >= 400) return;
      const route = req.routeOptions?.url ?? '';
      if (!route.startsWith('/api/') || NOISE.test(route)) return;
      const params = (req.params ?? {}) as Record<string, string>;
      const ref = params.mid ?? params.vid ?? params.sid ?? params.rid ?? params.tid ?? params.stage ?? '';
      ctx.db
        .prepare('INSERT INTO action_log (id, at, actor, method, route, project_id, ref, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(uid(), ctx.now().toISOString(), actorOf(ctx, req), req.method, route, projectOf(ctx, params, route), String(ref).slice(0, 80), reply.statusCode);
    } catch (e) {
      console.warn('[action-log]', (e as Error).message);
    }
  });
}

/** ניקוי יומי — השורות קטנות, אבל לא צריך אותן לנצח */
export function pruneActionLog(ctx: Ctx) {
  const before = new Date(ctx.now().getTime() - KEEP_DAYS * 86_400_000).toISOString();
  return Number(ctx.db.prepare('DELETE FROM action_log WHERE at < ?').run(before).changes);
}

/** הפעולה האחרונה של אוהד עצמו בפרויקט — הטייס לא דורס עבודה ידנית שקורית עכשיו (תשובה לטייס ושאלות מקדימות הן לא עבודה ידנית) */
export function lastOwnerActionAt(ctx: Ctx, projectId: string): string | null {
  return (
    ctx.db
      .prepare("SELECT MAX(at) AS at FROM action_log WHERE project_id = ? AND actor = 'owner' AND route NOT LIKE '/api/projects/:id/autopilot%' AND route NOT LIKE '/api/projects/:id/preflight%'")
      .get(projectId) as { at: string | null }
  ).at;
}
