/**
 * Worker: מריץ משימות מהתור, מתעד כל ניסיון, מבצע Retry עם backoff,
 * מזהה משימות תקועות ופרויקטים ללא התקדמות.
 * משימות של פרויקט מושהה/עצור לא נאספות.
 */
import { JOB_LABELS, type Job, type JobType } from '@apos/shared';
import { GateError, type Ctx } from '../context.js';
import { json, tx, uid } from '../db/db.js';
import { getJob, lastEventAt, listProjects, mapJob } from '../db/repo.js';
import { ProviderError } from '../providers/types.js';
import { emit } from '../workflow/events.js';
import { HANDLERS, type JobHandler } from './handlers.js';
import { clearJobSteps, runInJob } from '../services/step-cache.js';
import { checkForgottenTimer } from '../services/time.js';
import { closeDecidedQaAlerts, closeOldAttention, needsOwner, resolveAttention } from '../services/attention.js';
import { sendMorningBrief } from '../services/morning.js';
import { requeueStuckHfRuns } from '../services/hf-runs.js';
import { retryDeferredShotImages } from '../services/actions.js';
import { autopilotTick } from '../services/autopilot/engine.js';
import { requeueStuckAgentTasks } from '../services/agent-tasks.js';
import { autoQaSweep } from '../services/auto-qa.js';
import { requeueStuckEdits } from '../services/edit-plan.js';
import { dnaLearnSweep } from '../services/dna-learn.js';
import { pruneActionLog } from '../services/action-log.js';

const WORKER = 'worker';
/** כמה זמן משימה מחכה לגשר של ChatGPT לפני שהיא נכשלת */
const BRIDGE_WAIT_MS = 24 * 3600_000;
/**
 * תיקון עצמי: משימת כתיבה שנפלה על תקלה רגעית (Chrome / גשר / פריסה באמצע) חוזרת לתור לבד במקום להישאר "נכשלה".
 * רק טקסט — לא תמונות, וידאו או קריינות, שם הרצה כפולה עולה כסף. מספר מוגבל: תקלה קבועה עדיין מגיעה לאוהד.
 */
const HEAL_TYPES = new Set<JobType>(['script.generate', 'script.revise', 'storyboard.generate', 'shot.revise', 'feedback.review', 'lessons.distill', 'dna.learn', 'concept.propose', 'preflight.gaps', 'storyboard.qa', 'script.calibrate', 'script.qa']);
const HEAL_CODES = new Set(['bridge_timeout', 'bridge_error', 'restart']);
const MAX_HEALS = 3;
const HEAL_DELAY_MS = 15 * 60_000;

export function isRetryable(err: unknown): boolean {
  if (err instanceof ProviderError) return err.retryable;
  if (err instanceof GateError) return false;
  return true; // שגיאה לא צפויה — ננסה שוב עד למגבלת הניסיונות
}

export function backoffSeconds(ctx: Ctx, attempt: number): number {
  return ctx.config.jobs.retryBaseSeconds * 2 ** Math.max(0, attempt - 1);
}

function claimNext(ctx: Ctx): Job | null {
  return tx(ctx.db, () => {
    const ts = ctx.now().toISOString();
    const row = ctx.db
      .prepare(
        `SELECT j.* FROM jobs j JOIN projects p ON p.id = j.project_id
         WHERE j.status = 'queued' AND j.run_after <= ? AND p.pipeline_state = 'active'
         ORDER BY j.run_after, j.created_at LIMIT 1`,
      )
      .get(ts);
    if (!row) return null;
    const job = mapJob(row as any);
    const res = ctx.db
      .prepare(
        "UPDATE jobs SET status = 'running', attempts = attempts + 1, started_at = ?, heartbeat_at = ?, last_error = NULL WHERE id = ? AND status = 'queued'",
      )
      .run(ts, ts, job.id);
    if (Number(res.changes) !== 1) return null;
    const attempt = job.attempts + 1;
    ctx.db
      .prepare('INSERT INTO job_attempts (id, job_id, attempt, started_at) VALUES (?, ?, ?, ?)')
      .run(uid(), job.id, attempt, ts);
    emit(ctx, {
      projectId: job.projectId,
      type: 'job.started',
      actor: WORKER,
      message: `התחילה הרצה: ${JOB_LABELS[job.type]} (ניסיון ${attempt}/${job.maxAttempts})`,
      payload: { jobId: job.id, jobType: job.type, attempt },
    });
    return getJob(ctx.db, job.id);
  });
}

function closeAttempt(ctx: Ctx, job: Job, ok: boolean, error: string | null) {
  ctx.db
    .prepare('UPDATE job_attempts SET finished_at = ?, ok = ?, error = ? WHERE job_id = ? AND attempt = ?')
    .run(ctx.now().toISOString(), ok ? 1 : 0, error, job.id, job.attempts);
}

/** מטפל בכישלון: Retry אם אפשר, אחרת failed (הפרויקט יוצג כחסום בשלב המתאים). */
export function failJob(ctx: Ctx, job: Job, err: unknown, handlers: Record<JobType, JobHandler<any>> = HANDLERS) {
  const message = err instanceof Error ? err.message : String(err);
  const retryable = isRetryable(err);
  tx(ctx.db, () => {
    const cur = getJob(ctx.db, job.id);
    if (!cur || cur.status !== 'running') return; // בוטלה בינתיים
    closeAttempt(ctx, cur, false, message);
    // הגשר של ChatGPT כבוי: מחכים לו בלי לשרוף ניסיונות ובלי "נכשלה" (עד יממה)
    const created = new Date(cur.createdAt).getTime();
    if (err instanceof ProviderError && (err.code === 'bridge_offline' || err.code === 'bridge_login') && ctx.now().getTime() - created < BRIDGE_WAIT_MS) {
      const runAfter = new Date(ctx.now().getTime() + 60_000).toISOString();
      ctx.db
        .prepare("UPDATE jobs SET status = 'queued', attempts = MAX(attempts - 1, 0), run_after = ?, last_error = ?, heartbeat_at = NULL WHERE id = ?")
        .run(runAfter, message, cur.id);
      // ניסיון המתנה לא נרשם כניסיון, וההודעה נכתבת פעם אחת למשימה
      ctx.db.prepare('DELETE FROM job_attempts WHERE job_id = ? AND attempt = ?').run(cur.id, cur.attempts);
      const told = ctx.db.prepare("SELECT 1 FROM events WHERE type = 'job.retry_scheduled' AND json_extract(payload, '$.jobId') = ? AND json_extract(payload, '$.error') = ? LIMIT 1").get(cur.id, message);
      if (!told && err.code === 'bridge_login') {
        // רק אוהד יכול להתחבר: התראה אחת, שנסגרת לבד כשהכתיבה מצליחה (ראו execute)
        needsOwner(ctx, { projectId: cur.projectId, by: 'המערכת', text: 'ChatGPT לא מחובר בחלון Chrome של הגשר. תתחבר שם, והתסריט ימשיך לבד.' });
      }
      if (!told) {
        emit(ctx, { projectId: cur.projectId, type: 'job.retry_scheduled', actor: WORKER, message: `${JOB_LABELS[cur.type]}: ${message}`, payload: { jobId: cur.id, jobType: cur.type, error: message, runAfter } });
      }
      return;
    }
    const heals = Number(cur.payload.heals ?? 0);
    const transient = err instanceof ProviderError && HEAL_CODES.has(err.code) && HEAL_TYPES.has(cur.type);
    const restarted = transient && (err as ProviderError).code === 'restart';
    if (transient && heals < MAX_HEALS && ctx.now().getTime() - created < BRIDGE_WAIT_MS && (restarted || cur.attempts >= cur.maxAttempts)) {
      const delay = restarted ? 5_000 : HEAL_DELAY_MS;
      const runAfter = new Date(ctx.now().getTime() + delay).toISOString();
      // ניסיון אחד חוזר: לא מתחילים מחדש סבב שלם של ניסיונות
      ctx.db
        .prepare("UPDATE jobs SET status = 'queued', attempts = MAX(attempts - 1, 0), run_after = ?, last_error = ?, heartbeat_at = NULL, payload = json_set(payload, '$.heals', ?) WHERE id = ?")
        .run(runAfter, message, heals + 1, cur.id);
      ctx.db.prepare('DELETE FROM job_attempts WHERE job_id = ? AND attempt = ?').run(cur.id, cur.attempts);
      emit(ctx, {
        projectId: cur.projectId,
        type: 'job.retry_scheduled',
        actor: WORKER,
        message: `${JOB_LABELS[cur.type]}: תקלה רגעית (${message}). המערכת תנסה שוב לבד${restarted ? '' : ' בעוד 15 דקות'}.`,
        payload: { jobId: cur.id, jobType: cur.type, error: message, runAfter, heal: heals + 1 },
      });
      return;
    }
    if (retryable && cur.attempts < cur.maxAttempts) {
      const delay = backoffSeconds(ctx, cur.attempts);
      const runAfter = new Date(ctx.now().getTime() + delay * 1000).toISOString();
      ctx.db
        .prepare("UPDATE jobs SET status = 'queued', run_after = ?, last_error = ?, heartbeat_at = NULL WHERE id = ?")
        .run(runAfter, message, cur.id);
      emit(ctx, {
        projectId: cur.projectId,
        type: 'job.retry_scheduled',
        actor: WORKER,
        message: `ניסיון ${cur.attempts} נכשל (${message}). ניסיון חוזר בעוד ${delay} שניות.`,
        payload: { jobId: cur.id, jobType: cur.type, attempt: cur.attempts, error: message, runAfter },
      });
    } else {
      ctx.db
        .prepare("UPDATE jobs SET status = 'failed', finished_at = ?, last_error = ? WHERE id = ?")
        .run(ctx.now().toISOString(), message, cur.id);
      handlers[cur.type]?.onFinalFail?.(ctx, cur, err);
      emit(ctx, {
        projectId: cur.projectId,
        type: 'job.failed',
        actor: WORKER,
        message: `${JOB_LABELS[cur.type]} נכשלה${retryable ? ` אחרי ${cur.attempts} ניסיונות` : ''}: ${message}`,
        payload: { jobId: cur.id, jobType: cur.type, error: message, retryable },
      });
    }
  });
}

async function execute(ctx: Ctx, job: Job, handlers: Record<JobType, JobHandler<any>>) {
  const handler = handlers[job.type];
  // דופק: משימות ארוכות (וידאו) לא ייחשבו תקועות כל עוד התהליך חי
  const beat = setInterval(() => {
    try {
      ctx.db.prepare("UPDATE jobs SET heartbeat_at = ? WHERE id = ? AND status = 'running'").run(ctx.now().toISOString(), job.id);
    } catch {
      /* ignore */
    }
  }, 30_000);
  try {
    if (!handler) throw new GateError(`אין מטפל למשימה ${job.type}`);
    // שלבים שהסתיימו בניסיון קודם של המשימה הזו לא רצים שוב (ראו step-cache.ts)
    const result = await runInJob(ctx.db, job.id, () => handler.run(ctx, job));
    try {
      clearJobSteps(ctx.db, job.id);
    } catch {
      /* ignore */
    }
    tx(ctx.db, () => {
      const cur = getJob(ctx.db, job.id);
      if (!cur || cur.status !== 'running') {
        emit(ctx, {
          projectId: job.projectId,
          type: 'job.result_discarded',
          actor: WORKER,
          message: `תוצאת ${JOB_LABELS[job.type]} לא נשמרה — המשימה בוטלה בזמן הריצה`,
          payload: { jobId: job.id },
        });
        return;
      }
      const out = handler.persist(ctx, cur, result);
      ctx.db
        .prepare("UPDATE jobs SET status = 'succeeded', finished_at = ?, result = ?, last_error = NULL WHERE id = ?")
        .run(ctx.now().toISOString(), json(out), cur.id);
      closeAttempt(ctx, cur, true, null);
      if (cur.type === 'script.generate' || cur.type === 'script.revise') resolveAttention(ctx, { projectId: cur.projectId, match: 'ChatGPT לא מחובר' });
      emit(ctx, {
        projectId: cur.projectId,
        type: 'job.succeeded',
        actor: WORKER,
        message: `הושלמה: ${JOB_LABELS[cur.type]}`,
        payload: { jobId: cur.id, jobType: cur.type, result: out },
      });
    });
  } catch (err) {
    failJob(ctx, job, err, handlers);
  } finally {
    clearInterval(beat);
  }
}

/** מריץ משימה אחת אם קיימת. מחזיר true אם רצה משימה. */
export async function runOnce(ctx: Ctx, handlers = HANDLERS): Promise<boolean> {
  const job = claimNext(ctx);
  if (!job) return false;
  await execute(ctx, job, handlers);
  return true;
}

/** מריץ עד שהתור ריק (לבדיקות / הרצה ידנית). */
export async function drain(ctx: Ctx, handlers = HANDLERS, max = 50) {
  let n = 0;
  while (n < max && (await runOnce(ctx, handlers))) n++;
  return n;
}

/** משימות running שלא דיווחו heartbeat מעבר לסף — נחשבות תקועות. */
export function recoverStuckJobs(ctx: Ctx, opts: { all?: boolean } = {}) {
  const threshold = new Date(ctx.now().getTime() - ctx.config.jobs.stuckMinutes * 60_000).toISOString();
  const rows = opts.all
    ? ctx.db.prepare("SELECT * FROM jobs WHERE status = 'running'").all()
    : ctx.db.prepare("SELECT * FROM jobs WHERE status = 'running' AND heartbeat_at < ?").all(threshold);
  for (const r of rows) {
    const job = mapJob(r as any);
    failJob(
      ctx,
      job,
      new ProviderError(
        opts.all ? 'השרת הופעל מחדש באמצע הריצה' : `המשימה תקועה מעל ${ctx.config.jobs.stuckMinutes} דקות`,
        true,
        opts.all ? 'restart' : 'stuck',
      ),
    );
  }
  return rows.length;
}

/** פרויקט פעיל ללא אירוע התקדמות במשך X ימים — נרשם חסם "תקוע". */
export function detectStalledProjects(ctx: Ctx, isCompleted: (projectId: string) => boolean) {
  const limitMs = ctx.config.stalledProjectDays * 86_400_000;
  let count = 0;
  for (const p of listProjects(ctx.db)) {
    if (p.pipelineState !== 'active' || isCompleted(p.id)) continue;
    const last = lastEventAt(ctx.db, p.id) ?? p.createdAt;
    if (ctx.now().getTime() - new Date(last).getTime() < limitMs) continue;
    const key = `stalled:${p.id}:${last}`;
    const reason = `אין התקדמות מאז ${new Date(last).toLocaleDateString('he-IL')}`;
    const res = ctx.db
      .prepare(
        "INSERT OR IGNORE INTO blockers (id, project_id, stage, reason, source, dedupe_key, created_at) VALUES (?, ?, 'brief', ?, 'stalled', ?, ?)",
      )
      .run(uid(), p.id, reason, key, ctx.now().toISOString());
    if (Number(res.changes) > 0) {
      count++;
      emit(ctx, {
        projectId: p.id,
        type: 'project.stalled',
        actor: WORKER,
        message: reason,
        payload: { reason, blockerKey: key },
      });
    }
  }
  return count;
}

export interface WorkerHandle {
  stop(): Promise<void>;
}

/**
 * תחזוקה של מה שרץ אצל העובדים המקומיים: משימת Claude או רינדור שהעובד הפסיק לדווח עליהם חוזרים לתור פעם אחת
 * (בלי לשלם פעמיים) ואז מדווחים כתקלה — גם כשאף עובד לא פונה לשרת (העובד נפל ולא קם). רץ מהלולאה פעם בדקה.
 */
export function sweepLocalWork(ctx: Ctx) {
  for (const [name, run] of [['agent', requeueStuckAgentTasks], ['edit', requeueStuckEdits], ['auto-qa', autoQaSweep], ['dna', dnaLearnSweep], ['action-log', pruneActionLog]] as const) {
    try {
      run(ctx);
    } catch (err) {
      console.error(`[worker] ${name}`, err);
    }
  }
}

/** לולאת Worker בתהליך השרת. */
export function startWorker(ctx: Ctx, isCompleted: (projectId: string) => boolean): WorkerHandle {
  recoverStuckJobs(ctx, { all: true });
  let stopped = false;
  let running: Promise<void> = Promise.resolve();
  let lastMaintenance = 0;
  let lastPilot = 0;

  // כמה משימות במקביל (יצירת תמונות/וידאו לכמה שוטים בבת אחת)
  const inFlight = new Set<Promise<void>>();
  const loop = async () => {
    while (!stopped) {
      try {
        if (Date.now() - lastMaintenance > 60_000) {
          lastMaintenance = Date.now();
          recoverStuckJobs(ctx);
          // אוהד: חסמי "אין התקדמות מאז…" הוסרו — לא מזהים פרויקטים "תקועים" אוטומטית
          checkForgottenTimer(ctx);
          requeueStuckHfRuns(ctx);
          sweepLocalWork(ctx);
          try {
            closeOldAttention(ctx);
            closeDecidedQaAlerts(ctx);
            sendMorningBrief(ctx);
          } catch (err) {
            console.error('[worker] attention / morning brief', err);
          }
          // שוט שתוקן והתמונה החדשה שלו חיכתה להרצה אחרת — נשלח עכשיו אם אפשר
          try {
            retryDeferredShotImages(ctx);
          } catch (err) {
            console.error('[worker] deferred shot images', err);
          }
        }
        // הטייס האוטומטי: צעד אחד לכל פרויקט בכל סיבוב — כל העבודה עצמה רצה בתור המשימות ובעובדים
        if (Date.now() - lastPilot > 15_000) {
          lastPilot = Date.now();
          try {
            autopilotTick(ctx);
          } catch (err) {
            console.error('[worker] autopilot', err);
          }
        }
        let claimed = false;
        while (inFlight.size < Math.max(1, ctx.config.jobs.concurrency)) {
          const job = claimNext(ctx);
          if (!job) break;
          claimed = true;
          const p: Promise<void> = execute(ctx, job, HANDLERS).finally(() => inFlight.delete(p));
          inFlight.add(p);
        }
        if (!claimed) await new Promise((r) => setTimeout(r, ctx.config.jobs.pollMs));
      } catch (err) {
        console.error('[worker] loop error', err);
        await new Promise((r) => setTimeout(r, ctx.config.jobs.pollMs));
      }
    }
    await Promise.allSettled([...inFlight]);
  };
  running = loop();
  return {
    async stop() {
      stopped = true;
      await running;
    },
  };
}
