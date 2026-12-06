/**
 * המתאם היחיד של הטייס לשאר המודולים. כל קריאה החוצה עוברת מכאן, כך ששינוי חתימה במודול אחר נוגע בקובץ אחד.
 * המרות טיפוסים (casts) מותרות רק כאן.
 */
import { conceptText, shotFieldsSchema, type Media, type Project, type ProjectSettings, type QualityIssue } from '@apos/shared';
import { actorOf } from '../action-log.js';
import { autonomyMetrics } from '../metrics.js';
import { applyPreflight, buildPlan, preflightView, requestGaps, savePreflight, startAck, type PreflightInput } from '../preflight.js';
import { ownerCap, projectPolicy, setOwnerCap } from '../preflight-facts.js';
import { AUTOPILOT_ACTOR, NotFoundError, type Ctx } from '../../context.js';
import { json, parse } from '../../db/db.js';
import { currentStoryboard, getMedia, getProject, getShot, listGates, listJobs, listMedia, listRefsForStoryboard, listScripts, listShots, listProjects } from '../../db/repo.js';
import {
  activeShotFixes,
  approveScriptInternal,
  approveStoryboard,
  chooseFinalScript,
  completeBrief,
  recordClientApproval,
  requestShotFix,
  requestScriptChanges,
  updateBrief,
  updateProject,
} from '../../workflow/commands.js';
import { emit } from '../../workflow/events.js';
import {
  approveStage,
  handledRevisionShots,
  invalidateShotMotion,
  latestMedia,
  pickVersion,
  productionScript,
  regenerateItem,
  setItemApproval,
  realismOf,
  setMediaQa,
  setMediaRealism,
  storyboardEditingAfterApproval,
  type ProductionStage,
} from '../../workflow/production.js';
import { enqueueJob } from '../../workflow/queue.js';
import { generateVoiceover, narrationSource, readsText, voiceoverTakes } from '../../workflow/voiceover.js';
import { lastOwnerActionAt } from '../action-log.js';
import { cancelTask, listTasks, requestAgentTask, type AgentTask } from '../agent-tasks.js';
import { needsOwner, resolveAttention } from '../attention.js';
import { cancelEdit, editPlan, lastEdit, lastFinal, requestEdit } from '../edit-plan.js';
import { probeEditSources } from '../edit-probe.js';
import { spentCredits } from '../hf-ledger.js';
import { cancelHfRun, requestHfRun } from '../hf-runs.js';
import { requestMusic } from '../music.js';
import { latestQuality, listQuality } from '../quality.js';
import { scriptVerdict } from '../script-calibrate.js';
import { requestSfx, soundEffects } from '../sfx.js';
import { requestStoryboardQa, storyboardQaState } from '../storyboard-qa.js';
import { pickVoiceTake, requestVoiceQa, voiceQaOf } from '../voice-qa.js';
import { workerBeats } from '../worker-beats.js';

export { AUTOPILOT_ACTOR };
export { invalidateShotMotion, realismOf, setMediaRealism };
export {
  activeShotFixes,
  approveScriptInternal,
  approveStage,
  approveStoryboard,
  cancelEdit,
  cancelHfRun,
  cancelTask,
  chooseFinalScript,
  completeBrief,
  currentStoryboard,
  editPlan,
  emit,
  enqueueJob,
  generateVoiceover,
  getMedia,
  getProject,
  handledRevisionShots,
  lastEdit,
  lastFinal,
  lastOwnerActionAt,
  latestMedia,
  latestQuality,
  listGates,
  listJobs,
  listMedia,
  listProjects,
  listQuality,
  listRefsForStoryboard,
  listScripts,
  listShots,
  listTasks,
  narrationSource,
  needsOwner,
  pickVersion,
  pickVoiceTake,
  productionScript,
  readsText,
  recordClientApproval,
  regenerateItem,
  requestAgentTask,
  requestEdit,
  requestHfRun,
  requestMusic,
  requestScriptChanges,
  requestSfx,
  requestShotFix,
  requestStoryboardQa,
  requestVoiceQa,
  resolveAttention,
  scriptVerdict,
  setItemApproval,
  setMediaQa,
  soundEffects,
  spentCredits,
  storyboardEditingAfterApproval,
  storyboardQaState,
  updateBrief,
  updateProject,
  voiceQaOf,
  voiceoverTakes,
  workerBeats,
};
export type { AgentTask, ProductionStage };

/** הערת "נדרשים שינויים" האחרונה על גרסת תסריט */
export function scriptChangesNote(ctx: Ctx, versionId: string): string {
  const r = ctx.db
    .prepare("SELECT note FROM approvals WHERE subject_type = 'script_version' AND subject_id = ? AND decision = 'changes_requested' ORDER BY created_at DESC, rowid DESC LIMIT 1")
    .get(versionId) as { note: string } | undefined;
  return r?.note ?? '';
}

export interface HfRunRow {
  id: string;
  stage: string;
  scope: string;
  status: string;
  total: number;
  done: number;
  credits: number;
  error: string;
  requestedAt: string;
  autopilotRun: string | null;
}

/** הרצות היגספילד בקרדיטים של הפרויקט (מהחדשה לישנה) */
export function hfRunsOf(ctx: Ctx, projectId: string, limit = 30): HfRunRow[] {
  return (
    ctx.db
      .prepare('SELECT id, stage, scope, status, total, done, credits, error, requested_at, autopilot_run FROM hf_runs WHERE project_id = ? ORDER BY requested_at DESC, rowid DESC LIMIT ?')
      .all(projectId, limit) as Array<Record<string, unknown>>
  ).map((r) => ({
    id: String(r.id),
    stage: String(r.stage),
    scope: String(r.scope),
    status: String(r.status),
    total: Number(r.total) || 0,
    done: Number(r.done) || 0,
    credits: Number(r.credits) || 0,
    error: String(r.error ?? ''),
    requestedAt: String(r.requested_at),
    autopilotRun: (r.autopilot_run as string | null) ?? null,
  }));
}

/** העבודה של הרצת טייס שעוד לא הסתיימה (משימות סוכן, הרצות היגספילד, רינדורים) */
export function runWork(ctx: Ctx, runId: string) {
  const ids = (sql: string) => (ctx.db.prepare(sql).all(runId) as Array<{ id: string; status: string }>).map((r) => ({ id: r.id, status: r.status }));
  return {
    agent: ids("SELECT id, status FROM agent_tasks WHERE autopilot_run = ? AND status IN ('queued','running')"),
    hf: ids("SELECT id, status FROM hf_runs WHERE autopilot_run = ? AND status IN ('queued','running')"),
    edit: ids("SELECT id, status FROM edit_runs WHERE autopilot_run = ? AND status IN ('queued','running')"),
  };
}

/**
 * משימות התור (jobs) שהטייס הוסיף בהרצה הזאת ועוד לא נגמרו. בהשהיה ובעצירה הן מבוטלות כמו משימות הסוכן,
 * כדי שהעובד לא ימשיך לכתוב, להקליט או לייצר בשם טייס שעצר. מדיה שחיכתה למשימה מסומנת כנכשלה (לא נתקעת "בהקלטה").
 */
export function cancelRunJobs(ctx: Ctx, run: { id: string; projectId: string; startedAt: string }, includeRunning: boolean): number {
  const rows = ctx.db
    .prepare(
      `SELECT j.id, j.payload FROM jobs j
       WHERE j.project_id = ? AND j.status IN (${includeRunning ? "'queued','running'" : "'queued'"})
         AND (j.idempotency_key LIKE ? OR EXISTS (
           SELECT 1 FROM events e WHERE e.project_id = j.project_id AND e.type = 'job.queued' AND e.actor = ?
             AND json_extract(e.payload, '$.jobId') = j.id AND e.created_at >= ?))`,
    )
    .all(run.projectId, `autopilot:${run.id}:%`, AUTOPILOT_ACTOR, run.startedAt) as Array<{ id: string; payload: string }>;
  const at = ctx.now().toISOString();
  for (const r of rows) {
    ctx.db.prepare("UPDATE jobs SET status = 'cancelled', finished_at = ?, last_error = ? WHERE id = ? AND status IN ('queued','running')").run(at, 'בוטלה כשהטייס נעצר', r.id);
    const mediaId = String(parse<Record<string, unknown>>(r.payload, {})?.mediaId ?? '');
    if (mediaId) ctx.db.prepare("UPDATE media SET status = 'failed', error = ?, updated_at = ? WHERE id = ? AND status = 'generating'").run('המשימה בוטלה כשהטייס נעצר', at, mediaId);
  }
  return rows.length;
}

/** אורך הקבצים שנכנסים לעריכה נמדד ברקע (ffprobe, אסינכרוני); המדידה נקלטת בסיבוב הבא */
export function probeLater(ctx: Ctx, projectId: string) {
  probeEditSources(ctx, projectId).catch(() => undefined);
}

/**
 * מחליף מודל של שוטים ישירות (גם בסטורי בורד מאושר — updateShot עובד רק בטיוטה):
 * תמונה ידנית ← מודל התמונה של הפרויקט; הנפשה ידנית או של מודל שרק הבעלים מריץ ← מודל ההנפשה של הפרויקט.
 */
export function setShotModels(ctx: Ctx, shotIds: string[], pick: (shot: { imageModel: string; animationModel: string }) => { imageModel?: string; animationModel?: string }) {
  const at = ctx.now().toISOString();
  const changed: number[] = [];
  let projectId = '';
  for (const id of shotIds) {
    const shot = getShot(ctx.db, id);
    if (!shot) throw new NotFoundError('שוט');
    projectId = shot.projectId;
    const patch = pick(shot);
    if (!Object.keys(patch).length) continue;
    const fields = shotFieldsSchema.parse({ ...shot, ...patch });
    ctx.db.prepare('UPDATE shots SET fields = ?, updated_at = ? WHERE id = ?').run(json(fields), at, id);
    changed.push(shot.number);
  }
  if (changed.length && projectId)
    emit(ctx, { projectId, type: 'project.progress', actor: AUTOPILOT_ACTOR, message: `הוחלף מודל בשוטים ${changed.join(', ')}`, payload: { shotIds } });
  return changed;
}

export function setProjectSettings(ctx: Ctx, projectId: string, patch: Partial<ProjectSettings>): Project {
  return updateProject(ctx, projectId, { settings: patch });
}

export const voiceConfigured = (ctx: Ctx) => !!(ctx.providers as unknown as { voice?: { isConfigured(): boolean } }).voice?.isConfigured();
export const kieConfigured = (ctx: Ctx) => !!ctx.providers.media?.isConfigured();

/** בקשת משימת סוכן; תמיד מחזיר את המשימה (casts כאן בלבד) */
export function agentTask(ctx: Ctx, projectId: string, input: Parameters<typeof requestAgentTask>[2]): AgentTask {
  return requestAgentTask(ctx, projectId, input) as AgentTask;
}

export const mediaParams = (m: Media) => (m.params ?? {}) as Record<string, unknown>;
export const conceptTextOf = conceptText;

/** שאלות מקדימות ← ערכים אמיתיים באפיון (מודול F). לא חוסם את סגירת האפיון אם נכשל */
export function applyPreflightSafe(ctx: Ctx, projectId: string): string[] {
  try {
    return applyPreflight(ctx, projectId).filled;
  } catch (e) {
    if ((e as { statusCode?: number }).statusCode === 404) throw e;
    return [];
  }
}

/** מתי הסטורי בורד נפתח לעריכה בפעם האחרונה (מזהה האירוע + זמן; ריק = לא נפתח) */
export function lastReopen(ctx: Ctx, projectId: string, storyboardId: string): string {
  const r = ctx.db
    .prepare("SELECT id, created_at FROM events WHERE project_id = ? AND type = 'storyboard.reopened' AND json_extract(payload, '$.storyboardId') = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
    .get(projectId, storyboardId) as { id: string | number; created_at: string } | undefined;
  return r ? `${r.id}@${r.created_at}` : '';
}

/** הבעלים ענה "לרנדר בכל זאת" על תוכנית העריכה עם החתימה הזאת */
export function answeredRender(ctx: Ctx, runId: string, sig: string): boolean {
  return !!ctx.db
    .prepare("SELECT 1 FROM autopilot_decisions WHERE run_id = ? AND substr(key, 1, ?) = ? AND chosen = 'render' AND answered_at IS NOT NULL LIMIT 1")
    .get(runId, `edit:lint:${sig}:`.length, `edit:lint:${sig}:`);
}

export { applyPreflight, autonomyMetrics, buildPlan, ownerCap, preflightView, projectPolicy, requestGaps, savePreflight, setOwnerCap, startAck, actorOf };
export type { PreflightInput };
export type { Media, QualityIssue };
export { parse };
