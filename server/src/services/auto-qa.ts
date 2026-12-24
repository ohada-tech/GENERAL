/**
 * QA אוטומטי: כל טייק חדש (תמונה, קליפ, ליפסינק) נבדק לבד, לפני שאוהד מסתכל עליו.
 * אותה בדיקה של הכפתור (משימת qa של Claude במחשב), רק בלי לחיצה. היא לא מאשרת ולא דוחה כלום.
 * נחותה מכל דבר אחר: רצה אחרונה בתור, ומפנה את מקומה ברגע שאוהד או הטייס שולחים משימה.
 */
import type { Ctx } from '../context.js';
import { getProject } from '../db/repo.js';
import { latestMedia } from '../workflow/production.js';
import { AUTO_QA_BY, requestAgentTask } from './agent-tasks.js';
import { autopilotActive } from './autopilot/active.js';
import { claudeLoginLost } from './secrets.js';
import { workerOnline } from './worker-beats.js';

const SINCE = 'auto_qa_since';
/** מחכים רגע אחרי ההעלאה, כדי שסבב של כמה שוטים ייבדק יחד */
export const SETTLE_MS = 2 * 60_000;
/** משימה קצרה: כמה טייקים בכל פעם */
export const BATCH = 6;
export const PER_DAY = 80;
/** אחרי כישלון (Claude לא מחובר, מכסה) מחכים ולא מנסים בלולאה */
export const RETRY_MS = 30 * 60_000;
const MAX_TRIES = 2;

const STAGES = [
  ['images', 'frame'],
  ['animation', 'clip'],
  ['lipsync', 'lipsync'],
] as const;

/** שולח לכל היותר משימת בדיקה אחת בכל קריאה. מחזיר כמה טייקים נשלחו */
export function autoQaSweep(ctx: Ctx): number {
  const now = ctx.now();
  const row = ctx.db.prepare('SELECT value FROM meta WHERE key = ?').get(SINCE) as { value: string } | undefined;
  if (!row) {
    // רק טייקים שנוצרו מעכשיו: ההיסטוריה לא נבדקת בבת אחת
    ctx.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(SINCE, now.toISOString());
    return 0;
  }
  if (!workerOnline(ctx, 'agent') || claudeLoginLost()) return 0;
  // העובד מריץ משימה אחת בכל פעם — לא עומדים בתור מאחורי משימה אמיתית
  if (ctx.db.prepare("SELECT 1 FROM agent_tasks WHERE status IN ('queued','running') LIMIT 1").get()) return 0;
  const mine = ctx.db
    .prepare('SELECT status, input, finished_at FROM agent_tasks WHERE requested_by = ? AND requested_at >= ? ORDER BY requested_at DESC')
    .all(AUTO_QA_BY, new Date(now.getTime() - 24 * 3600_000).toISOString()) as Array<{ status: string; input: string | null; finished_at: string | null }>;
  if (mine[0]?.status === 'failed' && now.getTime() - new Date(mine[0].finished_at ?? 0).getTime() < RETRY_MS) return 0;
  const tries = new Map<string, number>();
  let today = 0;
  for (const t of mine) {
    if (t.status === 'cancelled') continue;
    const ids = targets(t.input);
    today += ids.length;
    for (const id of ids) tries.set(id, (tries.get(id) ?? 0) + 1);
  }
  const room = Math.min(BATCH, PER_DAY - today);
  if (room <= 0) return 0;
  const settled = new Date(now.getTime() - SETTLE_MS).toISOString();
  const projects = ctx.db
    .prepare(
      `SELECT m.project_id AS id, MAX(m.created_at) AS at FROM media m JOIN projects p ON p.id = m.project_id
       WHERE p.pipeline_state = 'active' AND m.status = 'ready' AND m.kind IN ('frame','clip','lipsync') AND m.created_at >= ?
         AND json_extract(m.params, '$.qa.verdict') IS NULL GROUP BY m.project_id ORDER BY at DESC`,
    )
    .all(row.value) as Array<{ id: string }>;
  for (const { id } of projects) {
    // הטייס בודק בעצמו, בסדר שלו
    if (getProject(ctx.db, id)?.settings.autoQa === false || autopilotActive(ctx, id)) continue;
    const all = [...latestMedia(ctx, id).latest.values()];
    for (const [stage, kind] of STAGES) {
      const due = all.filter(
        (m) => m.kind === kind && m.shotId && m.assetId && m.status === 'ready' && m.createdAt >= row.value && !(m.params as { qa?: unknown }).qa && (tries.get(m.id) ?? 0) < MAX_TRIES,
      );
      // עוד עולים טייקים לשלב הזה — מחכים לסוף הסבב
      if (!due.length || due.some((m) => m.createdAt > settled)) continue;
      const shotIds = due.slice(0, room).map((m) => m.shotId!);
      requestAgentTask(ctx, id, { kind: 'qa', stage, shotIds, by: AUTO_QA_BY });
      return shotIds.length;
    }
  }
  return 0;
}

function targets(input: string | null): string[] {
  try {
    const t = (JSON.parse(input ?? '{}') as { _targets?: unknown })._targets;
    return Array.isArray(t) ? t.map(String) : [];
  } catch {
    return [];
  }
}

/** הטייקים שנבדקים עכשיו או מחכים לבדיקה (גם כשהבדיקה הופעלה בכפתור) */
export function qaRunning(ctx: Ctx, projectId: string): string[] {
  const rows = ctx.db.prepare("SELECT input FROM agent_tasks WHERE project_id = ? AND kind = 'qa' AND status IN ('queued','running')").all(projectId) as Array<{ input: string | null }>;
  return [...new Set(rows.flatMap((r) => targets(r.input)))];
}
