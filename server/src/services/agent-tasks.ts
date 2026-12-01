/**
 * Claude כמנוע מאחורי הקלעים: כפתור במערכת יוצר משימה עם כל ההקשר, ועובד מקומי במחשב של אוהד
 * (~/.apos/agent-worker.cjs) מריץ אותה ב-Claude Code (מנוי Max, עם Chrome והסקילים שלו) ומחזיר תוצאה למסך.
 * סוגי משימות קבועים — ההוראות נבנות כאן, לא נכתבות בצ'אט.
 */
import { VIDEO_MODELS, hfVideoRes, isFaceShot, isVideoRes, videoModel, videoModelForShot, videoResLabel, type VideoRes } from '@apos/shared';
import type { Ctx } from '../context.js';
import { GateError, NotFoundError } from '../context.js';
import { uid } from '../db/db.js';
import { currentStoryboard, getProject, listShots } from '../db/repo.js';
import { emit } from '../workflow/events.js';
import { externalRequests, latestMedia } from '../workflow/production.js';

export const AGENT_KINDS = ['hf_unlimited', 'qa'] as const;
export type AgentKind = (typeof AGENT_KINDS)[number];
export type AgentStage = 'images' | 'animation';

export interface AgentTask {
  id: string;
  projectId: string;
  kind: AgentKind;
  stage: AgentStage;
  scope: 'pilot' | 'all';
  title: string;
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
  log: string;
  result: string;
  requestedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

type Row = {
  id: string;
  project_id: string;
  kind: AgentKind;
  stage: AgentStage;
  scope: 'pilot' | 'all';
  title: string;
  prompt: string;
  status: AgentTask['status'];
  log: string;
  result: string;
  requested_at: string;
  started_at: string | null;
  finished_at: string | null;
  shot_ids?: string | null;
  preview?: number;
  note?: string;
};
const map = (r: Row): AgentTask => ({
  id: r.id,
  projectId: r.project_id,
  kind: r.kind,
  stage: r.stage,
  scope: r.scope,
  title: r.title,
  status: r.status,
  log: r.log,
  result: r.result,
  requestedAt: r.requested_at,
  startedAt: r.started_at,
  finishedAt: r.finished_at,
});

const STAGE_HE: Record<AgentStage, string> = { images: 'תמונות', animation: 'הנפשה' };

function title(kind: AgentKind, stage: AgentStage, scope: 'pilot' | 'all') {
  if (kind === 'qa') return `בדיקת איכות · ${STAGE_HE[stage]}`;
  return `היגספילד אנלימיטד · ${STAGE_HE[stage]} · ${scope === 'pilot' ? 'פיילוט (שוט אחד)' : 'כל השוטים'}`;
}

/** הנפשה מותאמת: אילו שוטים ובאיזה מודל — Ohad בחר בכפתור */
export interface AnimPlanItem {
  shotId: string;
  shotNumber: number;
  face: boolean;
  model: string;
  /** איכות ההנפשה שתרוץ בפועל במודל (720p / 1080p / 4k) */
  resolution: VideoRes;
}
type Group = 'all' | 'faces' | 'others';
const GROUP_HE: Record<Group, string> = { all: 'כל השוטים', faces: 'שוטי פנים', others: 'שוטים בלי פנים' };

function animationPlan(
  ctx: Ctx,
  projectId: string,
  scope: 'pilot' | 'all',
  sel: { group: Group; model?: string; faceModel?: string; otherModel?: string; resolution?: string; faceResolution?: string; otherResolution?: string },
): AnimPlanItem[] {
  for (const id of [sel.model, sel.faceModel, sel.otherModel]) if (id && !VIDEO_MODELS.some((m) => m.id === id)) throw new GateError('מודל הנפשה לא מוכר', 400);
  for (const r of [sel.resolution, sel.faceResolution, sel.otherResolution]) if (r && !isVideoRes(r)) throw new GateError('איכות הנפשה לא מוכרת', 400);
  const p = getProject(ctx.db, projectId)!;
  const sb = currentStoryboard(ctx.db, projectId);
  const shots = new Map((sb ? listShots(ctx.db, sb.id) : []).map((x) => [x.id, x]));
  const req = externalRequests(ctx, projectId);
  let items = (req.animation as Array<{ shotId: string; shotNumber: number; approvedFrame?: unknown }>)
    .filter((i) => i.approvedFrame)
    .map((i) => {
      const s = shots.get(i.shotId);
      const face = !!s && isFaceShot(s);
      const chosen = (face ? sel.faceModel : sel.otherModel) || sel.model;
      const m = chosen ? videoModel(chosen) : videoModelForShot(s?.animationModel ?? '', p.settings.videoModel);
      const res = hfVideoRes(m.id, (face ? sel.faceResolution : sel.otherResolution) || sel.resolution);
      return { shotId: i.shotId, shotNumber: i.shotNumber, face, model: m.id, resolution: res };
    })
    .filter((i) => sel.group === 'all' || i.face === (sel.group === 'faces'));
  if (!items.length)
    throw new GateError(
      sel.group === 'faces' ? 'אין שוטי פנים עם תמונה מאושרת שמחכים להנפשה' : sel.group === 'others' ? 'אין שוטים בלי פנים עם תמונה מאושרת שמחכים להנפשה' : 'אין שוטים עם תמונה מאושרת שמחכים להנפשה',
      409,
    );
  if (scope === 'pilot') items = items.slice(0, 1);
  return items;
}

const modelName = (id: string) => videoModel(id).label.split(' · ')[0];

/** התמונה הנוכחית של כל שוט שמתקנים — הבסיס לעריכה */
function currentTakes(ctx: Ctx, projectId: string, shotIds: string[]) {
  const { latest } = latestMedia(ctx, projectId);
  const sb = currentStoryboard(ctx.db, projectId);
  const nums = new Map((sb ? listShots(ctx.db, sb.id) : []).map((x) => [x.id, x.number]));
  return shotIds
    .map((id) => {
      const m = latest.get(`frame:${id}`);
      return m && m.status !== 'failed' && m.status !== 'generating' ? `shot ${nums.get(id) ?? '?'} (id ${id}) → /api/media/${m.id}/file` : '';
    })
    .filter(Boolean)
    .join('; ');
}

/** ההוראות ל-Claude Code. באנגלית לדיוק; התוצאה לאוהד — בעברית */
function buildPrompt(
  ctx: Ctx,
  projectId: string,
  kind: AgentKind,
  stage: AgentStage,
  scope: 'pilot' | 'all',
  note: string,
  target: { shotIds?: string[]; variants?: number; plan?: AnimPlanItem[]; preview?: boolean } = {},
) {
  const p = getProject(ctx.db, projectId)!;
  const api = `API base: ${process.env.PUBLIC_URL || 'https://ai-production-ap.onrender.com'} — every request needs the header "Authorization: Bearer <token>", token = contents of ~/.apos-operator-token (strip whitespace; never print it).`;
  // תיקון ממוקד (שוטים מסוימים, טייק אחד): מהיר — בלי טעינת סקילים, כל השוטים במקביל, העלאה מיד כשמוכן
  const quickFix = kind === 'hf_unlimited' && stage === 'images' && !!target.shotIds?.length && (target.variants ?? 1) <= 1;
  const common = [
    `You are working for Ohad's AI video studio on project "${p.name}" (id ${projectId}) in the AI Production AP system. You were started by a button in the system — there is no human in this conversation; do the job end to end and do not ask questions.`,
    api,
    quickFix
      ? 'Follow the standing rules in ~/.claude/CLAUDE.md. This is a QUICK FIX that Ohad is watching live — do NOT load or read any skills, do not explore the system, do not send project updates; go straight to Higgsfield.'
      : 'Follow the standing rules in ~/.claude/CLAUDE.md and the relevant skills (video-qc, ai-video-director, ai-engine-selection) — they are part of this job.',
    note ? `Ohad's note for this run: ${note}` : '',
  ];
  const speed = quickFix
    ? [
        'SPEED (Ohad expects to see each new image within 1–2 minutes): open ONE Higgsfield tab and submit ALL the listed shots right away, one after another, without waiting for results (use every Unlimited slot). Then collect them. Upload EACH image the moment it is ready and passes a quick look — do not wait for the others. One take per shot; retry a shot at most once, only for a clear defect (broken anatomy, wrong text, the fix not applied). No long reports.',
        'ACCURACY: this is an EDIT, not a new shot. Put the current image of the shot as the FIRST reference in Nano Banana Pro and write the prompt as an edit: "Keep this exact image — same place, set and its condition, people, faces, wardrobe, props, framing, light and style. Change only: <the fix>". Never redesign the location (do not make it older, poorer, dirtier or different) unless the fix says so.',
      ]
    : [];
  if (kind === 'hf_unlimited' && target.preview && target.shotIds?.length) {
    // סטורי בורד בטיוטה: התמונה של השוט היא תמונה שהועלתה לשוט (previewAssetId), לא טייק של הפקה
    const ids = target.shotIds.join(', ');
    return [
      ...common,
      ...speed,
      "TASK: the storyboard is still a draft. These shots were corrected (Claude rewrote their prompts from Ohad's notes), but the image on each shot is the OLD one. Make a NEW storyboard image for each of them in Higgsfield (higgsfield.ai) in Ohad's Chrome, UNLIMITED ONLY.",
      `ONLY these shots (ids): ${ids}. GET /api/projects/:id/storyboard → "shots": for each listed shot use its corrected "imagePrompt" (plus character / wardrobe / composition), and "revisionNote" is what Ohad asked to change. Download the current image (GET /api/assets/<previewAssetId>/file with the auth header) and use it as a reference: change ONLY what the note asks for and keep everything else (characters, faces, framing, light, style) — Ohad said the rest is good. Use the approved references in "references" for that shot when there are any.`,
      `Model: Nano Banana Pro at 2K unless the project says otherwise (project imageModel: ${p.settings.imageModel}). Aspect ratio = the project's (GET /api/projects/:id → brief.aspectRatio).`,
      'HARD RULES: before every click on Generate, read the button — it must say "Unlimited". NEVER click a button that shows credits. If Unlimited is not available for this model, stop and report it.',
      'For each result: QA it at full resolution (anatomy, hands, faces/eyes, text letter by letter, the note was really fixed). Then upload it: POST /api/projects/:id/assets?kind=shot_image (multipart field "file") → {id}, and set it on the shot: PATCH /api/shots/<shotId> {"previewAssetId": <id>}. Do NOT use /media endpoints (the storyboard is not approved yet) and do not change any other shot field.',
      'Close the Chrome tabs you opened when done.',
      'FINAL ANSWER (it is shown to Ohad in the system): Hebrew, short — which shots got a new image, what changed in each, and anything that blocked you.',
    ]
      .filter(Boolean)
      .join('\n');
  }
  if (kind === 'hf_unlimited') {
    const what =
      stage === 'images'
        ? 'GET /api/projects/:id/production/requests → "images": one still per shot (prompt, aspect, characters, visualStyle, feedback from a rejected version).'
        : 'GET /api/projects/:id/production/requests → "animation": one clip per shot with an approved frame (approvedFrame.fileUrl — download it with the auth header and use it as the start frame).';
    const takes = quickFix ? currentTakes(ctx, projectId, target.shotIds!) : '';
    return [
      ...common,
      ...speed,
      `TASK: generate ${STAGE_HE[stage]} in Higgsfield (higgsfield.ai) in Ohad's Chrome, UNLIMITED ONLY.`,
      what,
      takes ? `Current image of each shot (download with the auth header and use it as the first reference): ${takes}` : '',
      target.plan
        ? `ONLY these shots, each in the animation model Ohad chose for it (do NOT switch models): ${target.plan
            .map((i) => `shot ${i.shotNumber} (id ${i.shotId}, ${i.face ? 'face shot' : 'no face'}) → ${modelName(i.model)} at ${videoResLabel(i.resolution)}`)
            .join('; ')}. Set the resolution / quality in Higgsfield to the one listed for each shot. If Unlimited is not available for a listed model, skip those shots and report it — never fall back to credits. If Unlimited is not available at the listed resolution, use the highest resolution that Unlimited allows for that model and say so in your report.`
        : target.shotIds
        ? `ONLY these shots (ids): ${target.shotIds.join(', ')} — call GET /api/projects/:id/production/requests?shotIds=${target.shotIds.join(',')} to get them even if they already have a take. "feedback" is what must be fixed — fix only that and keep everything else.`
        : scope === 'pilot'
          ? 'PILOT: do only the FIRST pending shot, then stop.'
          : 'Do ALL pending shots, one after another (open Unlimited slots in parallel when Higgsfield allows).',
      (target.variants ?? 1) > 1 ? `Make ${target.variants} different takes per shot and upload ALL of them with "variant": true (Ohad compares and picks).` : '',
      target.plan
        ? ''
        : `Model: images — Nano Banana Pro at 2K unless the project says otherwise (project imageModel: ${p.settings.imageModel}); animation — the shot's animation model (Kling 3.0 default). Aspect ratio from the requests response.`,
      'HARD RULES: before every click on Generate, read the button — it must say "Unlimited". NEVER click a button that shows credits. If Unlimited is not available for this model, stop and report it. Use approved references attached to the shot when there are any.',
      'For each result: QA it at full resolution (anatomy, hands, faces/eyes, product text read letter by letter, matches the shot prompt). Upload every take you keep with POST /api/projects/:id/media/from-url {"url": <result url>, "kind": "' +
        (stage === 'images' ? 'frame' : 'clip') +
        '", "shotId": <shotId>, "source": "higgsfield-unlimited", "model": <model>, "prompt": <prompt>, "note": <your QA finding in Hebrew, one line>}. If the URL needs login, download the file and use POST /api/projects/:id/media/upload?kind=..&shotId=..&source=higgsfield-unlimited (multipart field "file").',
      'Close the Chrome tabs you opened when done.',
      'FINAL ANSWER (it is shown to Ohad in the system): Hebrew, short — how many shots were generated and uploaded, QA problems per shot, and anything that blocked you.',
    ]
      .filter(Boolean)
      .join('\n');
  }
  return [
    ...common,
    `TASK: quality check of the ${STAGE_HE[stage]} that wait for Ohad's approval.`,
    'GET /api/projects/:id/production → stages[stage="' + stage + '"].items: each item.media with status "ready" is a candidate. Download each file (GET /api/media/:mid/file with the auth header) and check it at full resolution per the video-qc skill: anatomy, hands, faces and eyes, product shape/size/text letter by letter, set continuity against the other shots, match to the shot prompt (GET /api/projects/:id/storyboard for the shots). For video: at least 4 full frames per clip.',
    'Write your verdict on each media item: POST /api/media/:mid/qa {"verdict": "pass" | "fail", "note": "<Hebrew, one line: what is wrong and how to fix>"}. Do NOT approve or reject anything yourself — Ohad decides.',
    'FINAL ANSWER (shown to Ohad): Hebrew, short — how many passed, which failed and why, and the one fix you recommend first.',
  ]
    .filter(Boolean)
    .join('\n');
}

export function requestAgentTask(
  ctx: Ctx,
  projectId: string,
  input: {
    kind?: string;
    stage?: string;
    scope?: string;
    note?: string;
    shotIds?: string[];
    variants?: number;
    group?: string;
    model?: string;
    faceModel?: string;
    otherModel?: string;
    resolution?: string;
    faceResolution?: string;
    otherResolution?: string;
    /** תמונות סטורי בורד בטיוטה (previewAssetId) לשוטים שתוקנו — לא טייקים של הפקה */
    preview?: boolean;
  },
) {
  const p = getProject(ctx.db, projectId);
  if (!p) throw new NotFoundError('פרויקט');
  const kind = AGENT_KINDS.find((k) => k === input.kind);
  if (!kind) throw new GateError('סוג משימה לא מוכר', 400);
  const stage: AgentStage = input.stage === 'animation' ? 'animation' : 'images';
  const scope = input.scope === 'pilot' ? 'pilot' : 'all';
  for (const m of [input.model, input.faceModel, input.otherModel])
    if (typeof m === 'string' && m && !VIDEO_MODELS.some((x) => x.id === m)) throw new GateError('מודל הנפשה לא מוכר', 400);
  const active = ctx.db
    .prepare("SELECT * FROM agent_tasks WHERE project_id = ? AND kind = ? AND stage = ? AND status IN ('queued','running') ORDER BY requested_at, rowid")
    .all(projectId, kind, stage) as Row[];
  if (active.length) {
    // תיקון לשוטים נבחרים בזמן שמשימה כבר בתור / רצה: לא נזרק לפח —
    // מצטרף למשימה שעוד ממתינה (אותו סוג), או נכנס לתור אחרי המשימה שרצה עכשיו
    const ids = input.shotIds?.filter(Boolean) ?? [];
    if (!ids.length || input.variants && input.variants > 1) throw new GateError('המשימה הזו כבר רצה', 409);
    // משימה ממתינה מאותו סוג (שוטים נבחרים, טייק / תמונת סטורי בורד) — מצטרפים אליה.
    // אין כזו (רק משימה כללית, או מסוג אחר) — משימה חדשה בתור אחריה, לא שגיאה שמעלימה את התיקון
    const queued = active.find((t) => t.status === 'queued' && !!t.shot_ids && !!t.preview === !!input.preview);
    if (queued) {
      const prev = JSON.parse(queued.shot_ids!) as string[];
      const merged = [...new Set([...prev, ...ids])];
      const note = queued.note || String(input.note ?? '').slice(0, 500);
      if (merged.length === prev.length) {
        // אותו שוט תוקן שוב לפני שהמשימה התחילה — ההוראות נבנות מחדש מהשוט המעודכן
        ctx.db
          .prepare('UPDATE agent_tasks SET prompt = ? WHERE id = ?')
          .run(buildPrompt(ctx, projectId, kind, stage, queued.scope, note, { shotIds: merged, variants: 1, preview: !!queued.preview }), queued.id);
        return getTask(ctx, queued.id);
      }
      const t = queued.preview
        ? `היגספילד אנלימיטד · תמונות סטורי בורד · תיקון (${merged.length} שוטים)`
        : `היגספילד אנלימיטד · ${STAGE_HE[stage]} · תיקון (${merged.length} שוטים)`;
      ctx.db
        .prepare('UPDATE agent_tasks SET shot_ids = ?, title = ?, prompt = ? WHERE id = ?')
        .run(JSON.stringify(merged), t, buildPrompt(ctx, projectId, kind, stage, queued.scope, note, { shotIds: merged, variants: 1, preview: !!queued.preview }), queued.id);
      emit(ctx, { projectId, type: 'project.progress', actor: 'אוהד', message: `▶ נוסף למשימה שבתור: ${t}`, payload: { agentTask: queued.id } });
      return getTask(ctx, queued.id);
    }
    // משימה רצה עכשיו — המשימה החדשה נכנסת לתור אחריה (העובד מריץ אחת בכל פעם)
  }
  // הנפשה מותאמת באנלימיטד: קבוצת שוטים (פנים / שאר) ו/או מודל לבחירה
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  const group: Group = input.group === 'faces' || input.group === 'others' ? input.group : 'all';
  const sel = {
    group,
    model: str(input.model),
    faceModel: str(input.faceModel),
    otherModel: str(input.otherModel),
    resolution: str(input.resolution),
    faceResolution: str(input.faceResolution),
    otherResolution: str(input.otherResolution),
  };
  const custom =
    kind === 'hf_unlimited' &&
    stage === 'animation' &&
    !input.shotIds &&
    (group !== 'all' || !!sel.model || !!sel.faceModel || !!sel.otherModel || !!sel.resolution || !!sel.faceResolution || !!sel.otherResolution);
  const plan = custom ? animationPlan(ctx, projectId, scope, sel) : undefined;
  if (kind === 'hf_unlimited' && !input.shotIds && !plan) {
    const req = externalRequests(ctx, projectId);
    const pending = stage === 'images' ? req.images : (req.animation as Array<{ approvedFrame?: unknown }>).filter((i) => i.approvedFrame);
    if (!pending.length) throw new GateError(stage === 'images' ? 'אין שוטים שמחכים לתמונה' : 'אין שוטים עם תמונה מאושרת שמחכים להנפשה', 409);
  }
  const id = uid();
  const at = ctx.now().toISOString();
  const planModels = plan ? [...new Set(plan.map((i) => `${modelName(i.model)} ${videoResLabel(i.resolution)}`))].join(' + ') : '';
  const t = plan
    ? `היגספילד אנלימיטד · הנפשה · ${GROUP_HE[group]} · ${planModels} · ${scope === 'pilot' ? 'פיילוט (שוט אחד)' : `${plan.length} שוטים`}`
    : input.preview && input.shotIds
    ? `היגספילד אנלימיטד · תמונות סטורי בורד · תיקון (${input.shotIds.length} שוטים)`
    : input.shotIds
    ? `היגספילד אנלימיטד · ${STAGE_HE[stage]} · ${(input.variants ?? 1) > 1 ? `${input.variants} וריאציות` : 'תיקון'} (${input.shotIds.length} שוטים)`
    : title(kind, stage, scope);
  ctx.db
    .prepare(
      "INSERT INTO agent_tasks (id, project_id, kind, stage, scope, title, prompt, status, log, result, requested_at, shot_ids, preview, note) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', '', '', ?, ?, ?, ?)",
    )
    .run(
      id,
      projectId,
      kind,
      stage,
      scope,
      t,
      buildPrompt(ctx, projectId, kind, stage, scope, String(input.note ?? '').slice(0, 500), { shotIds: input.shotIds, variants: input.variants, plan, preview: !!input.preview }),
      at,
      input.shotIds?.length ? JSON.stringify(input.shotIds) : null,
      input.preview ? 1 : 0,
      String(input.note ?? '').slice(0, 500),
    );
  emit(ctx, { projectId, type: 'project.progress', actor: 'אוהד', message: `▶ נשלח ל-Claude: ${t}`, payload: { agentTask: id } });
  return getTask(ctx, id);
}

/** שוטים שתמונה חדשה שלהם כבר בדרך: משימת תמונות של Claude לשוטים האלה בתור או רצה */
export function pendingImageShots(ctx: Ctx, projectId: string): Map<string, 'queued' | 'running'> {
  const rows = ctx.db
    .prepare("SELECT status, shot_ids FROM agent_tasks WHERE project_id = ? AND stage = 'images' AND status IN ('queued','running') AND shot_ids IS NOT NULL")
    .all(projectId) as Array<{ status: 'queued' | 'running'; shot_ids: string }>;
  const out = new Map<string, 'queued' | 'running'>();
  for (const r of rows) {
    let ids: string[] = [];
    try {
      ids = JSON.parse(r.shot_ids);
    } catch {
      continue;
    }
    for (const id of ids) if (out.get(id) !== 'running') out.set(id, r.status);
  }
  // מסלול קרדיטים: הרצה של ה-CLI לשוטים נבחרים
  const runs = ctx.db
    .prepare("SELECT status, shot_ids FROM hf_runs WHERE project_id = ? AND stage = 'images' AND status IN ('queued','running') AND shot_ids IS NOT NULL")
    .all(projectId) as Array<{ status: 'queued' | 'running'; shot_ids: string }>;
  for (const r of runs) {
    let ids: string[] = [];
    try {
      ids = JSON.parse(r.shot_ids);
    } catch {
      continue;
    }
    for (const id of ids) if (out.get(id) !== 'running') out.set(id, r.status);
  }
  // שוט שתוקן ומחכה שההרצה הנוכחית תסתיים — יישלח לבד (shot_image_retry)
  for (const r of ctx.db.prepare('SELECT shot_id FROM shot_image_retry WHERE project_id = ?').all(projectId) as Array<{ shot_id: string }>)
    if (!out.has(r.shot_id)) out.set(r.shot_id, 'queued');
  return out;
}

export function getTask(ctx: Ctx, id: string) {
  const r = ctx.db.prepare('SELECT * FROM agent_tasks WHERE id = ?').get(id) as Row | undefined;
  if (!r) throw new NotFoundError('משימה');
  return map(r);
}

export function listTasks(ctx: Ctx, projectId: string) {
  return (ctx.db.prepare('SELECT * FROM agent_tasks WHERE project_id = ? ORDER BY requested_at DESC, rowid DESC LIMIT 20').all(projectId) as Row[]).map(map);
}

/** העובד במחשב: המשימה הבאה, עם ההוראות */
export function nextTask(ctx: Ctx) {
  const r = ctx.db.prepare("SELECT * FROM agent_tasks WHERE status = 'queued' ORDER BY requested_at, rowid LIMIT 1").get() as Row | undefined;
  if (!r) return null;
  ctx.db.prepare("UPDATE agent_tasks SET status = 'running', started_at = ? WHERE id = ?").run(ctx.now().toISOString(), r.id);
  return { ...map(r), status: 'running' as const, prompt: r.prompt };
}

export function reportTask(ctx: Ctx, id: string, body: { status?: string; log?: string; result?: string }) {
  const t = getTask(ctx, id);
  if (t.status === 'cancelled') return t;
  const status = body.status === 'done' || body.status === 'failed' ? body.status : t.status;
  const finished = status === 'done' || status === 'failed' ? ctx.now().toISOString() : null;
  ctx.db
    .prepare('UPDATE agent_tasks SET status = ?, log = ?, result = ?, finished_at = COALESCE(?, finished_at) WHERE id = ?')
    .run(status, String(body.log ?? t.log).slice(-4000), String(body.result ?? t.result).slice(0, 4000), finished, id);
  if (finished) {
    emit(ctx, {
      projectId: t.projectId,
      type: 'project.progress',
      actor: 'Claude',
      message: `${status === 'done' ? '✓' : '✗'} ${t.title}: ${String(body.result ?? '').slice(0, 300)}`,
      payload: { agentTask: id, status },
    });
  }
  return getTask(ctx, id);
}

export function cancelTask(ctx: Ctx, id: string) {
  const t = getTask(ctx, id);
  if (t.status === 'queued' || t.status === 'running')
    ctx.db.prepare("UPDATE agent_tasks SET status = 'cancelled', finished_at = ? WHERE id = ?").run(ctx.now().toISOString(), id);
  return getTask(ctx, id);
}
