/** הרכבת נתוני תצוגה (read models) ל-API. */
import { stageHint } from './stage-hint.js';
import type { DashboardData, Project, ProjectSummary } from '@apos/shared';
import type { Ctx } from '../context.js';
import {
  currentStoryboard,
  lastEventAt,
  listJobs,
  listProjects,
  listRefsForStoryboard,
  listScripts,
  listShots,
  openBlockers,
} from '../db/repo.js';
import { computeProjectState } from '../workflow/state.js';
import { trackedTotals } from './time.js';
import { lastProgressUpdate } from './progress.js';
import { lastShareFor } from './share.js';
import { productionOverview } from '../workflow/production.js';
import { planUsage, usageFor } from './usage.js';
import { revisionSummary } from './revisions.js';
import { canAutoLogo, projectLogo } from './logo.js';

export function projectState(ctx: Ctx, project: Project) {
  const storyboard = currentStoryboard(ctx.db, project.id);
  const shots = storyboard ? listShots(ctx.db, storyboard.id) : [];
  const shown = new Set(shots.map((s) => s.id));
  return computeProjectState({
    project,
    scripts: listScripts(ctx.db, project.id),
    storyboard,
    shots,
    refs: storyboard ? listRefsForStoryboard(ctx.db, storyboard.id).filter((r) => shown.has(r.shotId)) : [],
    jobs: listJobs(ctx.db, project.id, 20),
    blockers: openBlockers(ctx.db, project.id),
    lastActivityAt: lastEventAt(ctx.db, project.id),
    production: productionSummary(ctx, project.id),
    openRevision: revisionSummary(ctx, project.id, project.settings.includedRevisionRounds)?.open ?? null,
  });
}

function productionSummary(ctx: Ctx, projectId: string) {
  const o = productionOverview(ctx, projectId);
  return {
    kieConfigured: o.kieConfigured,
    generator: o.generator,
    storyboardEditing: o.storyboardEditing,
    stages: o.stages.map((s) => ({
      stage: s.stage,
      approved: !!s.gate?.approvedAt,
      items: s.items.map((it) => it.media?.status ?? null),
      pendingUsd: s.pendingEstimate.usd,
    })),
  };
}

export function dashboard(ctx: Ctx): DashboardData {
  const time = trackedTotals(ctx);
  const projects: ProjectSummary[] = listProjects(ctx.db).map((p) => {
    const state = projectState(ctx, p);
    return {
    id: p.id,
    name: p.name,
    clientName: p.clientName,
    brand: p.settings.brand,
    dueDate: p.brief.dueDate,
    updatedAt: p.updatedAt,
    state,
    stageHint: stageHint(ctx, p, state),
    trackedSec: time.byProject[p.id] ?? 0,
    cover: projectCover(ctx, p.id, p.clientName),
    logoAuto: canAutoLogo(ctx, p.id, p.clientName),
    lastUpdate: lastProgressUpdate(ctx, p.id),
    lastShare: lastShareFor(ctx, p.id),
    contact: { name: p.settings.contactName, phone: p.settings.contactPhone, nudgedAt: p.settings.nudgedAt },
    usage: usageFor(ctx, p.id),
    revisions: revisionSummary(ctx, p.id, p.settings.includedRevisionRounds),
    };
  });
  const unread = ctx.db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE read_at IS NULL').get() as { n: number };
  return { projects, unreadNotifications: Number(unread.n), weekTrackedSec: time.weekSec, planUsage: planUsage(ctx) };
}

/** תמונת שער: הלוגו של הלקוח; אם אין — הפריים הראשון בסטורי בורד (מאושר קודם), ואם אין — תמונה שהועלתה לשוט */
export function projectCover(ctx: Ctx, projectId: string, clientName = ''): ProjectSummary['cover'] {
  const logo = projectLogo(ctx, projectId, clientName);
  if (logo) return { assetId: logo, logo: true };
  const m = ctx.db
    .prepare(
      `SELECT m.id FROM media m LEFT JOIN shots s ON s.id = m.shot_id
       WHERE m.project_id = ? AND m.kind = 'frame' AND m.status IN ('approved', 'ready') AND m.asset_id IS NOT NULL AND COALESCE(s.hidden, 0) = 0
       ORDER BY (m.status = 'approved') DESC, s.number ASC, m.version DESC LIMIT 1`,
    )
    .get(projectId) as { id: string } | undefined;
  if (m) return { mediaId: m.id };
  const a = ctx.db
    .prepare('SELECT preview_asset_id AS id FROM shots WHERE project_id = ? AND preview_asset_id IS NOT NULL AND hidden = 0 ORDER BY number ASC LIMIT 1')
    .get(projectId) as { id: string } | undefined;
  return a ? { assetId: a.id } : null;
}

/** מפתח השוואה לשם לקוח: בלי רווחים כפולים ובלי הבדל בין אותיות גדולות לקטנות */
export function clientKey(name: string | undefined | null) {
  return (name ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

export interface SiblingProject {
  id: string;
  name: string;
  /** נמסר ללקוח או הושלם במערכת */
  done: boolean;
  updatedAt: string;
}

/** שאר הפרויקטים של אותו לקוח — למעבר מהיר מתוך עמוד הפרויקט. פתוחים קודם, ואז לפי עדכון אחרון */
export function siblingProjects(ctx: Ctx, project: Project): SiblingProject[] {
  const key = clientKey(project.clientName);
  if (!key) return [];
  return listProjects(ctx.db)
    .filter((p) => p.id !== project.id && clientKey(p.clientName) === key)
    .map((p) => ({
      id: p.id,
      name: p.name,
      done: !!p.deliveredAt || projectState(ctx, p).overallStatus === 'completed',
      updatedAt: p.updatedAt,
    }))
    .sort((a, b) => Number(a.done) - Number(b.done) || b.updatedAt.localeCompare(a.updatedAt));
}

export function isProjectCompleted(ctx: Ctx, projectId: string) {
  const p = listProjects(ctx.db).find((x) => x.id === projectId);
  return p ? projectState(ctx, p).overallStatus === 'completed' : true;
}
