/**
 * עלות לכל פרויקט — קרדיטים בהיגספילד, טוקנים של Claude Code וחלק מהמגבלה השבועית.
 * המחשב של אוהד שולח סיכום מלא (usage-sync.cjs) — כל סנכרון מחליף את הקודם.
 */
import {
  HF_CREDIT_USD,
  KIE_USD_PER_CREDIT,
  planUsageSchema,
  tokensTotal,
  usageSyncSchema,
  weeklyWindow,
  type PlanUsage,
  type ProjectUsage,
} from '@apos/shared';
import type { Ctx } from '../context.js';
import { GateError } from '../context.js';
import { tx } from '../db/db.js';

const meta = (ctx: Ctx, key: string) => (ctx.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value;
const setMeta = (ctx: Ctx, key: string, value: string) =>
  ctx.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);

export function syncUsage(ctx: Ctx, body: unknown) {
  const r = usageSyncSchema.safeParse(body);
  if (!r.success) throw new GateError('נתוני שימוש לא תקינים', 400);
  const now = ctx.now().toISOString();
  const known = new Set((ctx.db.prepare('SELECT id FROM projects').all() as Array<{ id: string }>).map((p) => p.id));
  let saved = 0;
  tx(ctx.db, () => {
    ctx.db.prepare('DELETE FROM project_usage').run();
    const ins = ctx.db.prepare(
      `INSERT INTO project_usage (project_id, hf_credits, kie_credits, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, week_weight, sessions, activity, human_activity, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const p of r.data.projects) {
      if (!known.has(p.projectId)) continue;
      const activity = JSON.stringify(p.activity.filter(([a, b]) => b >= a));
      const human = JSON.stringify(p.humanActivity.filter(([a, b]) => b >= a));
      ins.run(p.projectId, p.hfCredits, p.kieCredits, p.tokens.input, p.tokens.output, p.tokens.cacheRead, p.tokens.cacheWrite, p.weekWeight, p.sessions, activity, human, now);
      saved++;
    }
    setMeta(ctx, 'usage_week_total', JSON.stringify({ weekWeightTotal: r.data.weekWeightTotal, at: now }));
  });
  return { saved };
}

export function setPlanUsage(ctx: Ctx, body: unknown): PlanUsage {
  const r = planUsageSchema.safeParse(body);
  if (!r.success || !r.data.windows.length) throw new GateError('נתוני מגבלה לא תקינים', 400);
  const plan: PlanUsage = { windows: r.data.windows, at: ctx.now().toISOString() };
  setMeta(ctx, 'plan_usage', JSON.stringify(plan));
  return plan;
}

export function planUsage(ctx: Ctx): PlanUsage | null {
  const v = meta(ctx, 'plan_usage');
  return v ? (JSON.parse(v) as PlanUsage) : null;
}

/** רצפי העבודה בסשנים של הפרויקט מהסנכרון האחרון. null = אין נתוני סשנים לפרויקט */
export function sessionActivity(ctx: Ctx, projectId: string): { intervals: Array<[number, number]>; human: Array<[number, number]>; at: string } | null {
  const row = ctx.db.prepare('SELECT activity, human_activity, updated_at FROM project_usage WHERE project_id = ?').get(projectId) as
    | { activity: string; human_activity: string; updated_at: string }
    | undefined;
  if (!row) return null;
  const parse = (v: string) => {
    try {
      return JSON.parse(v || '[]') as Array<[number, number]>;
    } catch {
      return [];
    }
  };
  return { intervals: parse(row.activity), human: parse(row.human_activity), at: row.updated_at };
}

export function usageFor(ctx: Ctx, projectId: string): ProjectUsage | null {
  const row = ctx.db.prepare('SELECT * FROM project_usage WHERE project_id = ?').get(projectId) as
    | { hf_credits: number; kie_credits: number; input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number; week_weight: number; sessions: number; updated_at: string }
    | undefined;
  const kie = (
    ctx.db
      .prepare("SELECT COALESCE(SUM(cost_credits), 0) AS c, MAX(updated_at) AS at FROM media WHERE project_id = ? AND provider = 'kie' AND status != 'failed' AND cost_credits > 0")
      .get(projectId) as { c: number; at: string | null }
  );
  // טייקים שנמחקו מהסטורי בורד: העלות שלהם כבר שולמה
  const gone = ctx.db
    .prepare("SELECT COALESCE(SUM(cost_credits), 0) AS c FROM deleted_media WHERE project_id = ? AND provider = 'kie' AND status != 'failed' AND cost_credits > 0")
    .get(projectId) as { c: number };
  // KIE = מה שהמערכת הריצה (מדיה, גם טייקים שנמחקו) + מה שהסשנים הריצו ישירות (usage-sync)
  const kieTotal = kie.c + gone.c + (row?.kie_credits ?? 0);
  const kieCredits = Math.round(kieTotal * 100) / 100;
  const kieUsd = Math.round(kieTotal * KIE_USD_PER_CREDIT * 100) / 100;
  if (!row) {
    if (!kieCredits) return null;
    return { hfCredits: 0, hfUsd: 0, kieCredits, kieUsd, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, sessions: 0, weekShare: 0, weekPct: null, updatedAt: kie.at ?? ctx.now().toISOString() };
  }
  const tokens = { input: row.input_tokens, output: row.output_tokens, cacheRead: row.cache_read_tokens, cacheWrite: row.cache_write_tokens };
  const total = (JSON.parse(meta(ctx, 'usage_week_total') ?? '{}') as { weekWeightTotal?: number }).weekWeightTotal ?? 0;
  const weekShare = total > 0 ? Math.min(1, row.week_weight / total) : 0;
  const weekly = weeklyWindow(planUsage(ctx));
  return {
    hfCredits: Math.round(row.hf_credits * 100) / 100,
    hfUsd: Math.round(row.hf_credits * HF_CREDIT_USD * 100) / 100,
    kieCredits,
    kieUsd,
    tokens: { ...tokens, total: tokensTotal(tokens) },
    sessions: row.sessions,
    weekShare,
    weekPct: weekly ? Math.round(weekShare * weekly.percentUsed * 10) / 10 : null,
    updatedAt: row.updated_at,
  };
}
