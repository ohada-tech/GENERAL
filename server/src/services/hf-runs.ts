/**
 * הרצה בהיגספילד בלחיצת כפתור: אוהד לוחץ "הרץ" (פיילוט = שוט אחד, או הכל) על שלב התמונות / ההנפשה,
 * ועובד מקומי במחשב שלו (~/.apos/hf-worker.cjs) מריץ את ה-CLI של היגספילד בקרדיטים ומעלה את התוצאות
 * חזרה למערכת (/media/from-url). הלחיצה היא האישור לריצה — הכפתור מציג את העלות לפני.
 * מסלול אנלימיטד (דפדפן) לא רץ מכאן — רק מסלול הקרדיטים.
 */
import { VIDEO_MODELS, hfImageCredits, hfVideoCredits, hfVideoParams, hfVideoRes, isFaceShot, isVideoRes, videoModel, videoModelForShot, videoResLabel, type VideoModelDef } from '@apos/shared';
import type { Ctx } from '../context.js';
import { GateError, NotFoundError } from '../context.js';
import { uid } from '../db/db.js';
import { currentStoryboard, getProject, listRefsForStoryboard, listShots } from '../db/repo.js';
import { emit } from '../workflow/events.js';
import { externalRequests, latestMedia } from '../workflow/production.js';

/** שוטי הסטורי בורד הנוכחי לפי מזהה: מודל הנפשה ואורך */
function shotMap(ctx: Ctx, projectId: string) {
  const sb = currentStoryboard(ctx.db, projectId);
  return new Map((sb ? listShots(ctx.db, sb.id) : []).map((x) => [x.id, { m: x.animationModel, d: x.durationSec, face: isFaceShot(x) }]));
}

export type HfStage = 'images' | 'animation';
export type HfScope = 'pilot' | 'all';
/** אילו שוטים: הכל, רק שוטי פנים, או רק השוטים בלי פנים */
export type HfGroup = 'all' | 'faces' | 'others';

export interface HfRun {
  id: string;
  projectId: string;
  stage: HfStage;
  scope: HfScope;
  status: 'queued' | 'running' | 'done' | 'failed';
  total: number;
  done: number;
  credits: number;
  error: string;
  requestedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** הנפשת שוטי פנים בלבד (בקרדיטים גם כשהפרויקט על אנלימיטד) */
  faces: boolean;
  /** מודל הנפשה שנבחר בכפתור — גובר על ההמלצה של כל שוט */
  model: string | null;
  group: HfGroup;
  /** הנפשה מותאמת: מודל לשוטי הפנים ומודל לשאר (גוברים על model) */
  faceModel: string | null;
  otherModel: string | null;
  /** איכות ההנפשה שנבחרה (null = 720p); לפנים / לשאר גוברות */
  resolution: string | null;
  faceResolution: string | null;
  otherResolution: string | null;
}

type Row = {
  id: string;
  project_id: string;
  stage: HfStage;
  scope: HfScope;
  status: HfRun['status'];
  total: number;
  done: number;
  credits: number;
  error: string;
  requested_at: string;
  started_at: string | null;
  finished_at: string | null;
  shot_ids?: string | null;
  variants?: number;
  faces?: number;
  model?: string | null;
  shot_group?: string | null;
  face_model?: string | null;
  other_model?: string | null;
  resolution?: string | null;
  face_resolution?: string | null;
  other_resolution?: string | null;
};
const map = (r: Row): HfRun => ({
  id: r.id,
  projectId: r.project_id,
  stage: r.stage,
  scope: r.scope,
  status: r.status,
  total: r.total,
  done: r.done,
  credits: r.credits,
  error: r.error,
  requestedAt: r.requested_at,
  startedAt: r.started_at,
  finishedAt: r.finished_at,
  faces: !!r.faces,
  model: r.model ?? null,
  group: r.shot_group === 'faces' || r.shot_group === 'others' ? r.shot_group : r.faces ? 'faces' : 'all',
  faceModel: r.face_model ?? null,
  otherModel: r.other_model ?? null,
  resolution: r.resolution ?? null,
  faceResolution: r.face_resolution ?? null,
  otherResolution: r.other_resolution ?? null,
});

/** שם המודל ב-CLI של היגספילד */
const HF_IMAGE_JOB: Record<string, string> = { 'nano-banana-pro': 'nano_banana_pro', 'nano-banana-2': 'nano_banana_flash', 'seedream-5-lite': 'seedream_v5_lite' };
const HF_VIDEO_JOB: Record<string, string> = { 'kling-3.0': 'kling3_0', 'kling-4.0': 'kling4_0', 'seedance-2': 'seedance_2_0', 'seedance-2-mini': 'seedance_2_0_mini' };

export function lastHfRun(ctx: Ctx, projectId: string, stage: HfStage): HfRun | null {
  const r = ctx.db.prepare('SELECT * FROM hf_runs WHERE project_id = ? AND stage = ? ORDER BY requested_at DESC, rowid DESC LIMIT 1').get(projectId, stage) as Row | undefined;
  return r ? map(r) : null;
}

/** מה ירוץ: הפריטים שמחכים בשלב, פיילוט = הראשון בלבד */
function pendingItems(ctx: Ctx, projectId: string, stage: HfStage, shotIds?: string[]) {
  const req = externalRequests(ctx, projectId, shotIds ? { shotIds } : {});
  return (stage === 'images' ? req.images : req.animation) as Array<NonNullable<(typeof req.images)[number]> & { approvedFrame?: { fileUrl: string } | null; durationSec?: number }>;
}

/** רק הקבוצה שנבחרה: שוטי פנים / שוטים בלי פנים / הכל */
function groupItems<T extends { shotId: string }>(ctx: Ctx, projectId: string, items: T[], group: HfGroup) {
  if (group === 'all') return items;
  const shots = shotMap(ctx, projectId);
  return items.filter((i) => !!shots.get(i.shotId)?.face === (group === 'faces'));
}

/** מודל ההנפשה לשוט: הבחירה בכפתור (לפי פנים / שאר) ← מודל אחד לכולם ← ההמלצה בשוט */
function pickVideoModel(sel: { model?: string | null; faceModel?: string | null; otherModel?: string | null }, shot: { m: string; face: boolean } | undefined, projectDefault: string) {
  const chosen = (shot?.face ? sel.faceModel : sel.otherModel) || sel.model;
  return chosen ? videoModel(chosen) : videoModelForShot(shot?.m ?? '', projectDefault);
}

/** איכות ההנפשה לשוט: לפי פנים / שאר ← אחת לכולם */
function pickRes(sel: { resolution?: string | null; faceResolution?: string | null; otherResolution?: string | null }, shot: { face: boolean } | undefined) {
  return (shot?.face ? sel.faceResolution : sel.otherResolution) || sel.resolution || null;
}

const checkRes = (v: string | undefined) => {
  if (!v) return null;
  if (!isVideoRes(v)) throw new GateError('איכות הנפשה לא מוכרת', 400);
  return v;
};

function checkModel(id: string | undefined) {
  if (!id) return null;
  const m = VIDEO_MODELS.find((x) => x.id === id) ?? null;
  if (!m || !HF_VIDEO_JOB[m.id]) throw new GateError('מודל הנפשה לא מוכר', 400);
  return m;
}

export function requestHfRun(
  ctx: Ctx,
  projectId: string,
  stage: HfStage,
  scope: HfScope,
  opts: { shotIds?: string[]; variants?: number; faces?: boolean; model?: string; group?: HfGroup; faceModel?: string; otherModel?: string; custom?: boolean; resolution?: string; faceResolution?: string; otherResolution?: string } = {},
) {
  const p = getProject(ctx.db, projectId);
  if (!p) throw new NotFoundError('פרויקט');
  if (p.settings.generator !== 'higgsfield') throw new GateError('הפרויקט לא מוגדר על היגספילד', 409);
  const group: HfGroup = opts.group === 'faces' || opts.group === 'others' ? opts.group : opts.faces ? 'faces' : 'all';
  const faces = group === 'faces';
  const custom = !!opts.custom || group !== 'all';
  if (custom && stage !== 'animation') throw new GateError('הנפשה מותאמת (פנים / שאר / מודל לבחירה) היא רק בשלב ההנפשה', 400);
  // הנפשה מותאמת (כולל שוטי פנים): הלחיצה על הכפתור עם העלות היא האישור לקרדיטים, גם כשהפרויקט על אנלימיטד
  if (!custom && p.settings.hfRoute !== 'credits') throw new GateError('הרצה בלחיצה עובדת במסלול קרדיטים. באנלימיטד — Claude מריץ בדפדפן', 409);
  const model: VideoModelDef | null = checkModel(opts.model);
  const faceModel = checkModel(opts.faceModel);
  const otherModel = checkModel(opts.otherModel);
  const resolution = checkRes(opts.resolution);
  const faceResolution = checkRes(opts.faceResolution);
  const otherResolution = checkRes(opts.otherResolution);
  if ((resolution || faceResolution || otherResolution) && stage !== 'animation') throw new GateError('איכות הנפשה רלוונטית רק בשלב ההנפשה', 400);
  const active = ctx.db.prepare("SELECT 1 FROM hf_runs WHERE project_id = ? AND stage = ? AND status IN ('queued','running')").get(projectId, stage);
  if (active) throw new GateError('כבר יש הרצה פעילה בשלב הזה', 409);
  let items = pendingItems(ctx, projectId, stage, opts.shotIds);
  if (stage === 'animation') items = items.filter((i) => i.approvedFrame);
  items = groupItems(ctx, projectId, items, group);
  if (!items.length)
    throw new GateError(
      faces
        ? 'אין שוטי פנים עם תמונה מאושרת שמחכים להנפשה'
        : group === 'others'
          ? 'אין שוטים בלי פנים עם תמונה מאושרת שמחכים להנפשה'
          : stage === 'images'
            ? 'אין שוטים שמחכים לתמונה'
            : 'אין שוטים עם תמונה מאושרת שמחכים להנפשה',
      409,
    );
  if (scope === 'pilot') items = items.slice(0, 1);
  const variants = Math.max(1, Math.min(4, Math.round(opts.variants ?? 1)));
  const sel = { model: model?.id, faceModel: faceModel?.id, otherModel: otherModel?.id, resolution, faceResolution, otherResolution };
  const credits = Math.round(costOf(ctx, projectId, stage, items, sel) * variants * 100) / 100;
  const id = uid();
  const at = ctx.now().toISOString();
  ctx.db
    .prepare(
      "INSERT INTO hf_runs (id, project_id, stage, scope, status, total, done, credits, error, requested_at, shot_ids, variants, faces, model, shot_group, face_model, other_model, resolution, face_resolution, other_resolution) VALUES (?, ?, ?, ?, 'queued', ?, 0, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      id,
      projectId,
      stage,
      scope,
      items.length * variants,
      credits,
      at,
      opts.shotIds ? JSON.stringify(opts.shotIds) : null,
      variants,
      faces ? 1 : 0,
      model?.id ?? null,
      group,
      faceModel?.id ?? null,
      otherModel?.id ?? null,
      resolution,
      faceResolution,
      otherResolution,
    );
  const short = (m: VideoModelDef | null) => (m ? m.label.split(' · ')[0] : 'לפי השוט');
  const what = faces ? 'הנפשת שוטי פנים' : group === 'others' ? 'הנפשת השוטים בלי פנים' : stage === 'images' ? 'תמונות' : 'הנפשה';
  const models = faceModel || otherModel ? ` · פנים: ${short(faceModel ?? model)} · שאר: ${short(otherModel ?? model)}` : model ? ` · ${short(model)}` : '';
  const resText =
    faceResolution || otherResolution
      ? ` · איכות פנים: ${videoResLabel(faceResolution ?? resolution ?? '720p')} · שאר: ${videoResLabel(otherResolution ?? resolution ?? '720p')}`
      : resolution
        ? ` · ${videoResLabel(resolution)}`
        : '';
  emit(ctx, {
    projectId,
    type: 'project.progress',
    actor: 'אוהד',
    message: `▶ הרצה בהיגספילד (קרדיטים): ${what}${models}${resText} · ${scope === 'pilot' ? 'פיילוט (שוט אחד)' : `${items.length} שוטים`} · ~${credits} קרדיטים`,
    payload: { hfRun: id, stage, scope, credits, faces, group, model: model?.id ?? null, faceModel: faceModel?.id ?? null, otherModel: otherModel?.id ?? null, resolution, faceResolution, otherResolution },
  });
  return map(ctx.db.prepare('SELECT * FROM hf_runs WHERE id = ?').get(id) as Row);
}

function costOf(ctx: Ctx, projectId: string, stage: HfStage, items: Array<{ shotId: string; durationSec?: number }>, sel: { model?: string; faceModel?: string; otherModel?: string; resolution?: string | null; faceResolution?: string | null; otherResolution?: string | null }) {
  const p = getProject(ctx.db, projectId)!;
  if (stage === 'images') return items.length * hfImageCredits(p.settings.imageModel);
  const shots = shotMap(ctx, projectId);
  return items.reduce((a, it) => {
    const s = shots.get(it.shotId);
    return a + hfVideoCredits(pickVideoModel(sel, s, p.settings.videoModel).id, s?.d || 5, pickRes(sel, s));
  }, 0);
}

/** פרומפט לעריכה של הטייק הקודם: לשמור את כל התמונה ולשנות רק את מה שתוקן */
export function editPrompt(prompt: string) {
  return [
    'EDIT the first reference image (the previous take of this shot). Keep it the same picture: same location, set and its condition, characters, faces, wardrobe, props, framing, light and style.',
    'Change ONLY what the fix below asks for. Target description of the corrected shot:',
    prompt,
  ].join('\n');
}

/** העובד במחשב: הבקשה הבאה + כל מה שצריך כדי להריץ אותה ב-CLI */
export function nextHfRun(ctx: Ctx) {
  const r = ctx.db.prepare("SELECT * FROM hf_runs WHERE status = 'queued' ORDER BY requested_at, rowid LIMIT 1").get() as Row | undefined;
  if (!r) return null;
  const run = map(r);
  const p = getProject(ctx.db, run.projectId)!;
  ctx.db.prepare("UPDATE hf_runs SET status = 'running', started_at = ? WHERE id = ?").run(ctx.now().toISOString(), run.id);
  const shotIds = r.shot_ids ? (JSON.parse(r.shot_ids) as string[]) : undefined;
  const variants = Math.max(1, r.variants || 1);
  let items = pendingItems(ctx, run.projectId, run.stage, shotIds);
  if (run.stage === 'animation') items = items.filter((i) => i.approvedFrame);
  items = groupItems(ctx, run.projectId, items, run.group);
  items = items.slice(0, Math.ceil(run.total / variants));
  // וריאציות: אותו שוט כמה פעמים, כטייקים נוספים
  items = items.flatMap((it) => Array.from({ length: variants }, () => it));
  const sb = currentStoryboard(ctx.db, run.projectId);
  const refs = sb ? listRefsForStoryboard(ctx.db, sb.id).filter((x) => x.status === 'approved' && x.imageUrl) : [];
  const shots = shotMap(ctx, run.projectId);
  const aspect = externalRequests(ctx, run.projectId).aspect;
  const { latest } = latestMedia(ctx, run.projectId);
  // תיקון של תמונה קיימת: הטייק הקודם (שנפסל עם הערה) הוא הרפרנס הראשון, והמודל עורך אותו — לא מייצר שוט חדש מאפס
  const prevTake = (shotId: string, feedback: string) => {
    if (run.stage !== 'images' || !feedback) return null;
    const m = latest.get(`frame:${shotId}`);
    return m && m.status === 'rejected' ? `/api/media/${m.id}/file` : null;
  };
  return {
    run: { ...run, status: 'running' as const },
    project: { id: p.id, name: p.name },
    items: items.map((it) => {
      const s = shots.get(it.shotId);
      const vm = pickVideoModel(run, s, p.settings.videoModel);
      const res = pickRes(run, s);
      const prev = prevTake(it.shotId, it.feedback);
      return {
        shotId: it.shotId,
        shotNumber: it.shotNumber,
        kind: run.stage === 'images' ? 'frame' : 'clip',
        prompt: prev ? editPrompt(it.prompt) : it.prompt,
        feedback: it.feedback,
        job: run.stage === 'images' ? (HF_IMAGE_JOB[p.settings.imageModel] ?? 'nano_banana_pro') : (HF_VIDEO_JOB[vm.id] ?? 'kling3_0'),
        params:
          run.stage === 'images'
            ? { aspect_ratio: aspect, ...(/nano/.test(p.settings.imageModel) ? { resolution: '2k' } : {}) }
            : {
                aspect_ratio: aspect,
                duration: Math.max(4, Math.min(10, Math.round(s?.d || 5))),
                // Kling 4 בלי mode/resolution היה רץ כ-text-to-video ב-1080p — שולחים תמיד; יחס שהוא לא מכיר הולך לפי התמונה
                ...(res || vm.id === 'kling-4.0' ? hfVideoParams(vm.id, res) : {}),
                ...(vm.id === 'kling-4.0' && !['21:9', '16:9', '9:16', '1:1'].includes(aspect) ? { aspect_ratio: 'auto' } : {}),
              },
        credits: run.stage === 'images' ? hfImageCredits(p.settings.imageModel) : hfVideoCredits(vm.id, s?.d || 5, res),
        resolution: run.stage === 'animation' ? hfVideoRes(vm.id, res) : undefined,
        references:
          run.stage === 'images'
            ? [...(prev ? [prev] : []), ...refs.filter((x) => x.shotId === it.shotId).slice(0, prev ? 5 : 6).map((x) => x.imageUrl)]
            : [],
        startImage: run.stage === 'animation' ? (it.approvedFrame?.fileUrl ?? null) : null,
        variant: variants > 1 || !!shotIds,
      };
    }),
  };
}

export function reportHfRun(ctx: Ctx, runId: string, body: { done?: number; status?: string; error?: string }) {
  const r = ctx.db.prepare('SELECT * FROM hf_runs WHERE id = ?').get(runId) as Row | undefined;
  if (!r) throw new NotFoundError('הרצה');
  const status = body.status === 'done' || body.status === 'failed' ? body.status : r.status;
  const finished = status === 'done' || status === 'failed' ? ctx.now().toISOString() : null;
  ctx.db
    .prepare('UPDATE hf_runs SET done = ?, status = ?, error = ?, finished_at = COALESCE(?, finished_at) WHERE id = ?')
    .run(Math.max(0, Number(body.done ?? r.done)), status, String(body.error ?? r.error).slice(0, 500), finished, runId);
  if (finished) {
    emit(ctx, {
      projectId: r.project_id,
      type: 'project.progress',
      actor: 'היגספילד',
      message:
        status === 'done'
          ? `✓ ההרצה בהיגספילד הסתיימה: ${body.done ?? r.done}/${r.total} ${r.stage === 'images' ? 'תמונות' : 'קליפים'} מחכים לאישור שלך`
          : `✗ ההרצה בהיגספילד נכשלה: ${String(body.error ?? '').slice(0, 200)}`,
      payload: { hfRun: runId, status },
    });
  }
  return map(ctx.db.prepare('SELECT * FROM hf_runs WHERE id = ?').get(runId) as Row);
}

/** הרצה שנתקעה (העובד נפל באמצע) חוזרת לתור אחרי 40 דקות */
export function requeueStuckHfRuns(ctx: Ctx) {
  const cutoff = new Date(ctx.now().getTime() - 40 * 60_000).toISOString();
  ctx.db.prepare("UPDATE hf_runs SET status = 'queued' WHERE status = 'running' AND started_at < ?").run(cutoff);
}
