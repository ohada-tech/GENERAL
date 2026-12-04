/**
 * דופק של העובדים במחשב של אוהד: כל פנייה שלהם לשרת נרשמת, כדי שהטייס ידע להגיד
 * "המחשב כבוי" במקום לחכות בשקט.
 */
import type { WorkerBeat } from '@apos/shared';
import type { Ctx } from '../context.js';

/** agent = Claude Code · hf = היגספילד בקרדיטים · edit = מנוע העריכה · gpt / claude = הגשרים שכותבים טקסט */
export const WORKERS = ['agent', 'hf', 'edit', 'gpt', 'claude'] as const;
export type WorkerName = (typeof WORKERS)[number];
/** עובד שלא נשמע יותר מזה נחשב כבוי (הפנייה שלו היא כל כמה שניות; משימה ארוכה מדווחת בעצמה) */
export const BEAT_ONLINE_MS = 5 * 60_000;
/** לא כותבים לדיסק בכל פנייה (העובדים פונים כל כמה שניות) */
const WRITE_EVERY_MS = 30_000;

export function beat(ctx: Ctx, name: WorkerName, info = '') {
  const at = ctx.now();
  const cur = ctx.db.prepare('SELECT at, info FROM worker_beats WHERE name = ?').get(name) as { at: string; info: string } | undefined;
  if (cur && at.getTime() - new Date(cur.at).getTime() < WRITE_EVERY_MS && cur.info === info) return;
  ctx.db
    .prepare('INSERT INTO worker_beats (name, at, info) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET at = excluded.at, info = excluded.info')
    .run(name, at.toISOString(), info.slice(0, 120));
}

export function workerBeats(ctx: Ctx): WorkerBeat[] {
  const rows = ctx.db.prepare('SELECT name, at, info FROM worker_beats').all() as Array<{ name: string; at: string; info: string }>;
  const now = ctx.now().getTime();
  return WORKERS.map((name) => {
    const r = rows.find((x) => x.name === name);
    return { name, at: r?.at ?? '', info: r?.info ?? '', online: !!r && now - new Date(r.at).getTime() < BEAT_ONLINE_MS };
  });
}

export const workerOnline = (ctx: Ctx, name: WorkerName) => workerBeats(ctx).find((b) => b.name === name)!.online;
