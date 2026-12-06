/** נתיבי הטייס: שאלות מקדימות, הפעלה, תשובות, דוחות איכות ומדדים (רק בשרת). */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { NotFoundError, type Ctx } from '../context.js';
import { getProject } from '../db/repo.js';
import { actorOf } from '../services/action-log.js';
import { answerQuestion, pauseRun, resumeRun, runView, startRun, stopRun } from '../services/autopilot/engine.js';
import { autonomyMetrics, buildPlan, listQuality, preflightView, requestGaps, savePreflight, type PreflightInput } from '../services/autopilot/deps.js';
import { autopilotEnabled, listRuns, setMetaValue } from '../services/autopilot/store.js';
import { setStopOff, stopAgreement } from '../services/autopilot-stops.js';

export function registerAutopilotRoutes(app: FastifyInstance, ctx: Ctx) {
  const pid = (req: FastifyRequest) => (req.params as { id: string }).id;
  const body = (req: FastifyRequest) => (req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {});
  const by = (req: FastifyRequest) => actorOf(ctx, req);
  const mustProject = (id: string) => {
    if (!getProject(ctx.db, id)) throw new NotFoundError('פרויקט');
  };

  /* ---------- הטייס בפרויקט ---------- */
  app.get('/api/projects/:id/autopilot', async (req) => runView(ctx, pid(req)));
  app.post('/api/projects/:id/autopilot/start', async (req) => {
    const b = body(req);
    return startRun(ctx, pid(req), { policy: b.policy, ack: b.ack, by: by(req) });
  });
  app.post('/api/projects/:id/autopilot/pause', async (req) => pauseRun(ctx, pid(req), by(req)));
  app.post('/api/projects/:id/autopilot/resume', async (req) => resumeRun(ctx, pid(req), by(req)));
  app.post('/api/projects/:id/autopilot/stop', async (req) => stopRun(ctx, pid(req), by(req)));
  app.post('/api/projects/:id/autopilot/answer', async (req) => {
    const b = body(req);
    return answerQuestion(ctx, pid(req), {
      key: String(b.key ?? ''),
      chosen: String(b.chosen ?? ''),
      note: typeof b.note === 'string' ? b.note : '',
      chips: Array.isArray(b.chips) ? b.chips.map(String) : [],
      shots: Array.isArray(b.shots) ? (b.shots as Array<{ shotId: string; note: string; pick?: string }>) : [],
      by: by(req),
      ownerConfirmed: b.ownerConfirmed === true,
    });
  });

  /* ---------- שאלות מקדימות ---------- */
  app.get('/api/projects/:id/preflight', async (req) => preflightView(ctx, pid(req)));
  app.put('/api/projects/:id/preflight', async (req) => savePreflight(ctx, pid(req), body(req) as PreflightInput, by(req)));
  app.post('/api/projects/:id/preflight/gaps', async (req) => requestGaps(ctx, pid(req)));
  app.post('/api/projects/:id/preflight/plan', async (req) => {
    mustProject(pid(req));
    return buildPlan(ctx, pid(req));
  });

  /* ---------- איכות ומדדים ---------- */
  app.get('/api/projects/:id/quality', async (req) => {
    mustProject(pid(req));
    return { reports: listQuality(ctx, pid(req)) };
  });
  app.get('/api/metrics/autonomy', async (req) => {
    const project = String((req.query as { project?: string }).project ?? '').trim();
    if (project) mustProject(project);
    return autonomyMetrics(ctx, project || undefined);
  });

  /* ---------- כל ההרצות ומתג כללי ---------- */
  app.get('/api/autopilot', async () => ({ enabled: autopilotEnabled(ctx), runs: listRuns(ctx) }));
  /* ---------- תחנות הסטודיו (מצב צל): הצעה בלבד, משנה רק הבעלים ---------- */
  app.get('/api/autopilot/stops', async () => ({ stops: stopAgreement(ctx) }));
  app.post('/api/autopilot/stops/:stop', async (req) => ({
    stops: setStopOff(ctx, (req.params as { stop: string }).stop, body(req).off !== false, by(req)),
  }));
  app.post('/api/autopilot/enabled', async (req) => {
    setMetaValue(ctx, 'autopilot_enabled', body(req).enabled === false ? '0' : '1');
    return { enabled: autopilotEnabled(ctx) };
  });
}
