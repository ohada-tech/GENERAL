/** שמירה וקריאה של הרצות הטייס, היומן והשאלות. בלי לוגיקה של הפקה. */
import {
  autopilotPolicySchema,
  type AutopilotDecision,
  type AutopilotLogEntry,
  type AutopilotPolicy,
  type AutopilotQuestion,
  type AutopilotStatus,
  type AutopilotStep,
  type AutopilotWait,
  type QuestionType,
} from '@apos/shared';
import type { Ctx } from '../../context.js';
import { json, parse, uid } from '../../db/db.js';
import type { ActionRow, Run, RunState } from './types.js';

type RunRow = {
  id: string;
  project_id: string;
  status: AutopilotStatus;
  step: AutopilotStep;
  waiting_for: AutopilotWait;
  reason: string;
  policy: string;
  question: string | null;
  state: string;
  spent_credits: number;
  waiting_since: string | null;
  next_tick_at: string | null;
  started_at: string;
  updated_at: string;
  finished_at: string | null;
};

const policyOf = (v: string): AutopilotPolicy => {
  const p = autopilotPolicySchema.safeParse(parse<unknown>(v, {}));
  return p.success ? p.data : autopilotPolicySchema.parse({});
};

const mapRun = (r: RunRow): Run => ({
  id: r.id,
  projectId: r.project_id,
  status: r.status,
  step: r.step,
  waitingFor: r.waiting_for,
  reason: r.reason,
  policy: policyOf(r.policy),
  question: r.question ? parse<AutopilotQuestion | null>(r.question, null) : null,
  state: parse<RunState>(r.state, {}),
  spentCredits: Number(r.spent_credits) || 0,
  waitingSince: r.waiting_since,
  nextTickAt: r.next_tick_at,
  startedAt: r.started_at,
  updatedAt: r.updated_at,
  finishedAt: r.finished_at,
});

export const getRun = (ctx: Ctx, id: string): Run | null => {
  const r = ctx.db.prepare('SELECT * FROM autopilot_runs WHERE id = ?').get(id) as RunRow | undefined;
  return r ? mapRun(r) : null;
};

export const activeRun = (ctx: Ctx, projectId: string): Run | null => {
  const r = ctx.db.prepare("SELECT * FROM autopilot_runs WHERE project_id = ? AND status IN ('running','waiting','paused') LIMIT 1").get(projectId) as RunRow | undefined;
  return r ? mapRun(r) : null;
};

export const lastRun = (ctx: Ctx, projectId: string): Run | null => {
  const r = ctx.db.prepare('SELECT * FROM autopilot_runs WHERE project_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1').get(projectId) as RunRow | undefined;
  return r ? mapRun(r) : null;
};

export const listRuns = (ctx: Ctx, limit = 50): Run[] =>
  (ctx.db.prepare('SELECT * FROM autopilot_runs ORDER BY started_at DESC, rowid DESC LIMIT ?').all(limit) as RunRow[]).map(mapRun);

/** הרצות שהגיע הזמן לקדם: עבר המועד, או קרה משהו בפרויקט מאז הסיבוב הקודם */
export const dueRuns = (ctx: Ctx, limit: number): Run[] =>
  (
    ctx.db
      .prepare(
        `SELECT r.* FROM autopilot_runs r
         WHERE r.status IN ('running','waiting')
           AND (r.next_tick_at IS NULL OR r.next_tick_at <= ?
                OR EXISTS (SELECT 1 FROM events e WHERE e.project_id = r.project_id AND e.created_at > r.updated_at))
         ORDER BY COALESCE(r.next_tick_at, ''), r.started_at LIMIT ?`,
      )
      .all(ctx.now().toISOString(), limit) as RunRow[]
  ).map(mapRun);

export function insertRun(ctx: Ctx, projectId: string, policy: AutopilotPolicy, state: RunState): Run {
  const id = uid();
  const at = ctx.now().toISOString();
  ctx.db
    .prepare("INSERT INTO autopilot_runs (id, project_id, status, step, policy, state, started_at, updated_at) VALUES (?, ?, 'running', 'brief', ?, ?, ?, ?)")
    .run(id, projectId, json(policy), json(state), at, at);
  return getRun(ctx, id)!;
}

export type RunPatch = Partial<Pick<Run, 'status' | 'step' | 'waitingFor' | 'reason' | 'policy' | 'question' | 'state' | 'spentCredits' | 'waitingSince' | 'nextTickAt' | 'finishedAt'>>;

export function updateRun(ctx: Ctx, id: string, p: RunPatch) {
  const sets: string[] = ['updated_at = ?'];
  const args: Array<string | number | null> = [ctx.now().toISOString()];
  const put = (col: string, v: string | number | null) => {
    sets.push(`${col} = ?`);
    args.push(v);
  };
  if (p.status !== undefined) put('status', p.status);
  if (p.step !== undefined) put('step', p.step);
  if (p.waitingFor !== undefined) put('waiting_for', p.waitingFor);
  if (p.reason !== undefined) put('reason', p.reason.slice(0, 600));
  if (p.policy !== undefined) put('policy', json(p.policy));
  if (p.question !== undefined) put('question', p.question ? json(p.question) : null);
  if (p.state !== undefined) put('state', json(p.state));
  if (p.spentCredits !== undefined) put('spent_credits', p.spentCredits);
  if (p.waitingSince !== undefined) put('waiting_since', p.waitingSince);
  if (p.nextTickAt !== undefined) put('next_tick_at', p.nextTickAt);
  if (p.finishedAt !== undefined) put('finished_at', p.finishedAt);
  ctx.db.prepare(`UPDATE autopilot_runs SET ${sets.join(', ')} WHERE id = ?`).run(...args, id);
}

/* ---------- יומן ---------- */

/** רושם שורה. key = פעולה חד-פעמית בהרצה: אם כבר נרשמה, מחזיר null ולא רושם שוב */
export function addLog(
  ctx: Ctx,
  runId: string,
  e: { step: AutopilotStep; kind: AutopilotLogEntry['kind']; message: string; key?: string; data?: Record<string, unknown> | null },
): string | null {
  const id = uid();
  const r = ctx.db
    .prepare('INSERT OR IGNORE INTO autopilot_log (id, run_id, at, step, kind, message, action_key, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, runId, ctx.now().toISOString(), e.step, e.kind, e.message.slice(0, 600), e.key ?? null, e.data ? json(e.data) : null);
  return Number(r.changes) === 1 ? id : null;
}

export function setLogData(ctx: Ctx, logId: string, data: Record<string, unknown>) {
  ctx.db.prepare('UPDATE autopilot_log SET data = ? WHERE id = ?').run(json(data), logId);
}

export function actionRows(ctx: Ctx, runId: string): ActionRow[] {
  return (
    ctx.db.prepare('SELECT action_key, at, step, data FROM autopilot_log WHERE run_id = ? AND action_key IS NOT NULL ORDER BY at, rowid').all(runId) as Array<{
      action_key: string;
      at: string;
      step: AutopilotStep;
      data: string | null;
    }>
  ).map((r) => ({ key: r.action_key, at: r.at, step: r.step, data: parse<Record<string, unknown>>(r.data, {}) ?? {} }));
}

export function listLog(ctx: Ctx, runId: string, limit = 200): AutopilotLogEntry[] {
  return (
    ctx.db.prepare('SELECT id, at, step, kind, message, data FROM autopilot_log WHERE run_id = ? ORDER BY at DESC, rowid DESC LIMIT ?').all(runId, limit) as Array<{
      id: string;
      at: string;
      step: AutopilotStep;
      kind: AutopilotLogEntry['kind'];
      message: string;
      data: string | null;
    }>
  ).map((r) => ({ id: r.id, at: r.at, step: r.step, kind: r.kind, message: r.message, data: r.data ? parse<Record<string, unknown> | null>(r.data, null) : null }));
}

/* ---------- שאלות והחלטות ---------- */

type DecRow = {
  id: string;
  run_id: string;
  project_id: string;
  key: string;
  gate: string;
  type: QuestionType;
  recommended: string;
  why: string;
  chosen: string;
  by_whom: AutopilotDecision['by'];
  chips: string;
  note: string;
  agreed: number | null;
  critical: number;
  asked_at: string;
  answered_at: string | null;
};
const mapDec = (r: DecRow): AutopilotDecision => ({
  id: r.id,
  runId: r.run_id,
  projectId: r.project_id,
  key: r.key,
  gate: r.gate,
  type: r.type,
  recommended: r.recommended,
  why: r.why,
  chosen: r.chosen,
  by: r.by_whom,
  chips: parse<string[]>(r.chips, []),
  note: r.note,
  agreed: r.agreed === null || r.agreed === undefined ? null : !!r.agreed,
  critical: !!r.critical,
  askedAt: r.asked_at,
  answeredAt: r.answered_at,
});

export const listDecisions = (ctx: Ctx, runId: string): AutopilotDecision[] =>
  (ctx.db.prepare('SELECT * FROM autopilot_decisions WHERE run_id = ? ORDER BY asked_at, rowid').all(runId) as DecRow[]).map(mapDec);

export const openDecision = (ctx: Ctx, runId: string): AutopilotDecision | null => {
  const r = ctx.db.prepare('SELECT * FROM autopilot_decisions WHERE run_id = ? AND answered_at IS NULL ORDER BY asked_at DESC, rowid DESC LIMIT 1').get(runId) as DecRow | undefined;
  return r ? mapDec(r) : null;
};

export function insertDecision(ctx: Ctx, run: Run, q: AutopilotQuestion, gate: string): string {
  const id = uid();
  ctx.db
    .prepare('INSERT INTO autopilot_decisions (id, run_id, project_id, key, gate, stop, type, options, recommended, why, asked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, run.id, run.projectId, q.key, gate, q.stop ?? null, q.type, json(q.options), q.recommended, q.why, ctx.now().toISOString());
  return id;
}

export function closeDecision(
  ctx: Ctx,
  id: string,
  a: { chosen: string; by: AutopilotDecision['by']; note?: string; chips?: string[]; agreed: boolean | null; critical?: boolean },
) {
  ctx.db
    .prepare('UPDATE autopilot_decisions SET chosen = ?, by_whom = ?, note = ?, chips = ?, agreed = ?, critical = ?, answered_at = ? WHERE id = ? AND answered_at IS NULL')
    .run(a.chosen, a.by, (a.note ?? '').slice(0, 4000), json(a.chips ?? []), a.agreed === null ? null : a.agreed ? 1 : 0, a.critical ? 1 : 0, ctx.now().toISOString(), id);
}

/* ---------- מתג כללי ---------- */

export const metaValue = (ctx: Ctx, key: string): string => ((ctx.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? '');
export const setMetaValue = (ctx: Ctx, key: string, value: string) =>
  ctx.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
export const autopilotEnabled = (ctx: Ctx) => metaValue(ctx, 'autopilot_enabled') !== '0';
