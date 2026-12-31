/**
 * הרצה בהיגספילד בלחיצת כפתור: אוהד לוחץ "הרץ" (פיילוט = שוט אחד, או הכל) על שלב התמונות / ההנפשה,
 * ועובד מקומי במחשב שלו (~/.apos/hf-worker.cjs) מריץ את ה-CLI של היגספילד בקרדיטים ומעלה את התוצאות
 * חזרה למערכת (/media/from-url). הלחיצה היא האישור לריצה — הכפתור מציג את העלות לפני.
 * מסלול אנלימיטד (דפדפן) לא רץ מכאן — רק מסלול הקרדיטים.
 *
 * כל שוט × טייק הוא שורה ביומן (hf-ledger.ts) שנפתחת עם הבקשה: עובד שנפל, תשובה שאבדה או לחיצה חוזרת
 * ממשיכים את אותה שורה. כשהטייס מבקש (ctx.auto), השער guardSpend נבדק לפני שההרצה נרשמת.
 */
import {
  VIDEO_MODELS,
  hfImageCredits,
  hfVideoCredits,
  hfVideoParams,
  hfVideoRes,
  isFaceShot,
  isGenerativeShot,
  isOwnerOnlyModel,
  intoneAspect,
  isVideoRes,
  knownVideoModel,
  modelFamily,
  videoModel,
  videoModelForShot,
  videoResLabel,
  type AutopilotPolicy,
  type VideoModelDef,
} from '@apos/shared';
import type { Ctx } from '../context.js';
import { AUTOPILOT_ACTOR, GateError, NotFoundError } from '../context.js';
import { tx, uid } from '../db/db.js';
import { currentStoryboard, getProject, listRefsForStoryboard, listShots } from '../db/repo.js';
import { emit } from '../workflow/events.js';
import { externalRequests, latestMedia } from '../workflow/production.js';
import {
  AMBIGUOUS,
  OLD_WORKER,
  closeItems,
  failItem,
  guardSpend,
  isIdentifiedRun,
  itemSig,
  itemView,
  livePolicy,
  markDone,
  reportHfItem,
  reservedOf,
  round2,
  runItems,
  runLimits,
  setItemSig,
  setRunWorker,
  settle,
  touchRun,
  unresolvedItems,
  type HfItemKind,
  type HfItemReport,
  type HfItemRow,
  type HfRunItem,
  type HfRunLimits,
} from './hf-ledger.js';
import { artifactOf } from './quality.js';
import { beat } from './worker-beats.js';

/** שוטי הסטורי בורד הנוכחי לפי מזהה: מודל הנפשה ואורך */
function shotMap(ctx: Ctx, projectId: string) {
  const sb = currentStoryboard(ctx.db, projectId);
  return new Map(
    (sb ? listShots(ctx.db, sb.id) : []).map((x) => [
      x.id,
      { m: x.animationModel, d: x.durationSec, face: isFaceShot(x), number: x.number, frame: isGenerativeShot(x, 'frame'), clip: isGenerativeShot(x, 'clip'), lipsync: x.lipsync },
    ]),
  );
}
type ShotInfo = { m: string; d: number; face: boolean };

/** lipsync = Intone על שוטי ליפסינק (קטע הקריינות + התמונה המאושרת) */
export type HfStage = 'images' | 'animation' | 'lipsync';
export type HfScope = 'pilot' | 'all';
/** אילו שוטים: הכל, רק שוטי פנים, או רק השוטים בלי פנים */
export type HfGroup = 'all' | 'faces' | 'others';

export interface HfRun {
  id: string;
  projectId: string;
  stage: HfStage;
  scope: HfScope;
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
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
  /** מי ביקש, ובשם איזו הרצת טייס (null = לחיצה של אוהד) */
  requestedBy: string;
  autopilotRun: string | null;
  /** סימן החיים האחרון מהעובד, וכמה פעמים ההרצה חזרה לתור כי הוא נעלם */
  beatAt: string | null;
  requeued: number;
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
  requested_by?: string;
  autopilot_run?: string | null;
  beat_at?: string | null;
  requeued?: number;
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
  requestedBy: r.requested_by ?? '',
  autopilotRun: r.autopilot_run ?? null,
  beatAt: r.beat_at ?? null,
  requeued: r.requeued ?? 0,
});
const runRow = (ctx: Ctx, id: string) => ctx.db.prepare('SELECT * FROM hf_runs WHERE id = ?').get(id) as Row | undefined;
const ts = (ctx: Ctx) => ctx.now().toISOString();

/** שם המודל ב-CLI של היגספילד */
const HF_IMAGE_JOB: Record<string, string> = { 'nano-banana-pro': 'nano_banana_pro', 'nano-banana-2': 'nano_banana_flash', 'seedream-5-lite': 'seedream_v5_lite' };
const HF_VIDEO_JOB: Record<string, string> = { 'kling-3.0': 'kling3_0', 'kling-4.0': 'kling4_0', 'seedance-2': 'seedance_2_0', 'seedance-2-mini': 'seedance_2_0_mini', 'seedance-2.5': 'seedance_2_5', 'seedance-2.5-draft': 'seedance_2_5', 'happy-wan': 'happy_wan', 'happy-wan-prime': 'happy_wan_prime' };
/** יחסי מסך שהמודל מקבל; יחס אחר נשלח כ-auto (לפי התמונה) */
const KLING4_ASPECTS = ['21:9', '16:9', '9:16', '1:1'];
const HF_ONLY_ASPECTS = [...KLING4_ASPECTS, '4:3', '3:4'];

export function lastHfRun(ctx: Ctx, projectId: string, stage: HfStage): HfRun | null {
  const r = ctx.db.prepare('SELECT * FROM hf_runs WHERE project_id = ? AND stage = ? ORDER BY requested_at DESC, rowid DESC LIMIT 1').get(projectId, stage) as Row | undefined;
  return r ? map(r) : null;
}

/** פריט שמחכה לייצור בשלב (מה ש-jobBuilder צריך) */
type Pending = { shotId: string; shotNumber: number; prompt: string; feedback: string; approvedFrame?: { fileUrl: string } | null; durationSec?: number; segment?: string | null };

/** הפרומפט של Intone: הדמות אומרת את הקטע למצלמה, וכל השאר נשאר כמו בתמונה */
export const LIPSYNC_PROMPT =
  'The character in the image speaks the line in the audio directly to the camera. Natural lip and jaw movement matched exactly to the audio, closed mouth in the pauses, subtle natural head motion and blinks. Keep the same face, identity, wardrobe, framing, set and light as the image. No other motion.';

/**
 * שוטי ליפסינק שמחכים: מסומנים lipsync, יש תמונה מאושרת וקטע קריינות מוכן, ואין עדיין טייק ליפסינק תקין
 * (או שהשוט נבחר במפורש — תיקון).
 */
function lipsyncPending(ctx: Ctx, projectId: string, shotIds?: string[]): Pending[] {
  const sb = currentStoryboard(ctx.db, projectId);
  const { latest } = latestMedia(ctx, projectId);
  return (sb ? listShots(ctx.db, sb.id) : [])
    .filter((s) => s.lipsync && (!shotIds || shotIds.includes(s.id)))
    .map((s) => {
      const frame = latest.get(`frame:${s.id}`);
      const seg = latest.get(`vo_segment:${s.id}`);
      const cur = latest.get(`lipsync:${s.id}`);
      if (!frame || frame.status !== 'approved' || !seg || seg.status !== 'ready') return null;
      if (cur?.status === 'generating') return null;
      if (!shotIds && cur && (cur.status === 'ready' || cur.status === 'approved')) return null;
      return {
        shotId: s.id,
        shotNumber: s.number,
        prompt: LIPSYNC_PROMPT,
        feedback: cur?.status === 'rejected' || shotIds ? (cur?.note ?? '') : '',
        approvedFrame: { fileUrl: `/api/media/${frame.id}/file` },
        durationSec: s.durationSec,
        segment: `/api/media/${seg.id}/file`,
      };
    })
    .filter((x): x is NonNullable<typeof x> => !!x);
}

/** מה ירוץ: הפריטים שמחכים בשלב, פיילוט = הראשון בלבד */
function pendingItems(ctx: Ctx, projectId: string, stage: HfStage, shotIds?: string[]): Pending[] {
  if (stage === 'lipsync') return lipsyncPending(ctx, projectId, shotIds);
  const req = externalRequests(ctx, projectId, shotIds ? { shotIds } : {});
  return (stage === 'images' ? req.images : req.animation) as unknown as Pending[];
}
/** הפריטים שאפשר להריץ עכשיו: בהנפשה ובליפסינק — רק עם תמונה מאושרת */
const runnable = (ctx: Ctx, projectId: string, stage: HfStage, shotIds?: string[]) =>
  pendingItems(ctx, projectId, stage, shotIds).filter((i) => stage === 'images' || i.approvedFrame);
const kindOf = (stage: HfStage) => (stage === 'images' ? 'frame' : stage === 'animation' ? 'clip' : 'lipsync') as HfItemKind;

/** רק הקבוצה שנבחרה: שוטי פנים / שוטים בלי פנים / הכל */
function groupItems<T extends { shotId: string }>(ctx: Ctx, projectId: string, items: T[], group: HfGroup) {
  if (group === 'all') return items;
  const shots = shotMap(ctx, projectId);
  return items.filter((i) => !!shots.get(i.shotId)?.face === (group === 'faces'));
}

type Sel = { model?: string | null; faceModel?: string | null; otherModel?: string | null; resolution?: string | null; faceResolution?: string | null; otherResolution?: string | null };

/** מודל ההנפשה לשוט: הבחירה בכפתור (לפי פנים / שאר) ← מודל אחד לכולם ← ההמלצה בשוט */
function pickVideoModel(sel: Sel, shot: { m: string; face: boolean } | undefined, projectDefault: string) {
  const chosen = (shot?.face ? sel.faceModel : sel.otherModel) || sel.model;
  const m = chosen ? videoModel(chosen) : videoModelForShot(shot?.m ?? '', projectDefault);
  // מודל שרץ רק באנלימיטד לא קיים ב-CLI
  return HF_VIDEO_JOB[m.id] ? m : videoModel('kling-3.0');
}

/** בטייס אין נפילה שקטה למודל אחר: שם שאין לו ודאות ב-CLI = model null. replace = מודל ברירת המחדל במקום מודל שרק אוהד מריץ */
function autoVideoModel(sel: Sel, shot: ShotInfo | undefined, projectDefault: string, policy: AutopilotPolicy): { text: string; model: VideoModelDef | null } {
  const text = ((shot?.face ? sel.faceModel : sel.otherModel) || sel.model || shot?.m?.trim() || projectDefault).trim();
  if (isOwnerOnlyModel(text) && policy.ownerOnlyModels === 'replace') {
    const d = knownVideoModel(projectDefault);
    const model = d && !isOwnerOnlyModel(d.id) ? d : videoModel('kling-3.0');
    return { text: model.id, model };
  }
  const m = knownVideoModel(text);
  return { text: m?.id ?? text, model: m && HF_VIDEO_JOB[m.id] ? m : null };
}

/** איכות ההנפשה לשוט: לפי פנים / שאר ← אחת לכולם */
function pickRes(sel: Sel, shot: { face: boolean } | undefined) {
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
  if (m?.unlimitedOnly) throw new GateError(`${m.label.split(' · ')[0]} רץ רק באנלימיטד. לבחור "אנלימיטד" או מודל אחר`, 400);
  if (!m || !HF_VIDEO_JOB[m.id]) throw new GateError('מודל הנפשה לא מוכר', 400);
  return m;
}

function shotRefs<T extends { shotId: string; category: string }>(refs: T[], shotId: string): T[] {
  const mine = refs.filter((x) => x.shotId === shotId);
  return [...mine.filter((x) => x.category === 'fix').reverse(), ...mine.filter((x) => x.category !== 'fix')];
}

/**
 * מה שנשלח למודל עבור שוט אחד — אותו חישוב בבקשה (עלות, טביעת אצבע) ובמסירה לעובד.
 * auto = מדיניות הטייס; בלעדיה הכל כמו שאוהד רואה על הכפתור.
 */
function jobBuilder(ctx: Ctx, projectId: string, stage: HfStage, sel: Sel, auto: AutopilotPolicy | null) {
  const p = getProject(ctx.db, projectId)!;
  const sb = currentStoryboard(ctx.db, projectId);
  const refs = sb ? listRefsForStoryboard(ctx.db, sb.id).filter((x) => x.status === 'approved' && x.imageUrl) : [];
  const shots = shotMap(ctx, projectId);
  const aspect = externalRequests(ctx, projectId).aspect;
  const { latest } = latestMedia(ctx, projectId);
  // תיקון של תמונה קיימת: הטייק הקודם (שנפסל עם הערה) הוא הרפרנס הראשון, והמודל עורך אותו — לא מייצר שוט חדש מאפס
  const prevTake = (shotId: string, feedback: string) => {
    if (stage !== 'images' || !feedback) return null;
    const m = latest.get(`frame:${shotId}`);
    return m && m.status === 'rejected' ? `/api/media/${m.id}/file` : null;
  };
  if (stage === 'lipsync') {
    // Intone: בלי מחיר ידוע מראש — ההערכה היא התקרה לשוט שהבעלים קבע (lipsyncCredits). 0 = לא ידוע, והשער מסרב
    const ceiling = auto && auto.lipsyncCredits > 0 ? auto.lipsyncCredits : Number.NaN;
    return (it: Pending) => {
      const frame = it.approvedFrame?.fileUrl ?? null;
      const item = {
        shotId: it.shotId,
        shotNumber: it.shotNumber,
        kind: 'lipsync' as HfItemKind,
        prompt: it.prompt,
        feedback: it.feedback,
        job: 'intone',
        // פנים = 1080p; יחס התמונה של הפרויקט (הקרוב ביותר ש-Intone מקבל)
        params: { resolution: '1080p', aspect_ratio: intoneAspect(aspect) } as Record<string, unknown>,
        credits: ceiling,
        resolution: '1080p' as string | undefined,
        references: [] as string[],
        startImage: null as string | null,
        endImage: null as string | null,
        audio: it.segment ? [it.segment] : [],
        // image_references = [דמות, מיקום]: התמונה המאושרת משמשת גם כדמות וגם כמיקום (אין עדיין חיתוך פנים / פלייט)
        characterImages: frame ? [frame] : [],
        locationImage: frame,
      };
      return {
        item,
        est: ceiling,
        model: 'intone',
        known: !!frame && !!it.segment,
        sig: artifactOf(item.job, JSON.stringify(item.params), item.prompt, item.feedback, item.audio.join('\n'), item.characterImages.join('\n'), item.locationImage),
      };
    };
  }
  return (it: Pending) => {
    const s = shots.get(it.shotId);
    const picked = auto && stage === 'animation' ? autoVideoModel(sel, s, p.settings.videoModel, auto) : null;
    const vm = picked?.model ?? pickVideoModel(sel, s, p.settings.videoModel);
    const res = pickRes(sel, s);
    const prev = prevTake(it.shotId, it.feedback);
    const duration = Math.max(4, Math.min(10, Math.round(s?.d || 5)));
    const credits = stage === 'images' ? hfImageCredits(p.settings.imageModel) : hfVideoCredits(vm.id, s?.d || 5, res);
    const item = {
      shotId: it.shotId,
      shotNumber: it.shotNumber,
      kind: (stage === 'images' ? 'frame' : 'clip') as HfItemKind,
      prompt: prev ? editPrompt(it.prompt) : it.prompt,
      feedback: it.feedback,
      job: stage === 'images' ? (HF_IMAGE_JOB[p.settings.imageModel] ?? 'nano_banana_pro') : (HF_VIDEO_JOB[vm.id] ?? 'kling3_0'),
      params:
        (stage === 'images'
          ? { aspect_ratio: aspect, ...(/nano/.test(p.settings.imageModel) ? { resolution: '2k' } : {}) }
          : {
              aspect_ratio: aspect,
              duration,
              // Kling 4 בלי mode/resolution היה רץ כ-text-to-video ב-1080p, ו-Seedance 2.5 בלי mode מסרב לתמונה — שולחים תמיד; יחס שהוא לא מכיר הולך לפי התמונה
              ...(res || vm.hfOnly ? hfVideoParams(vm.id, res) : {}),
              ...(vm.hfOnly && !(vm.id === 'kling-4.0' ? KLING4_ASPECTS : HF_ONLY_ASPECTS).includes(aspect) ? { aspect_ratio: 'auto' } : {}),
            } as Record<string, unknown>),
      credits,
      resolution: (stage === 'animation' ? hfVideoRes(vm.id, res) : undefined) as string | undefined,
      // תמונות שאוהד צירף לתיקון קודמות לשאר הרפרנסים (החדשה ביותר ראשונה), כדי שלא ייחתכו במגבלת 6
      references: stage === 'images' ? [...(prev ? [prev] : []), ...shotRefs(refs, it.shotId).slice(0, prev ? 5 : 6).map((x) => x.imageUrl)] : [],
      startImage: stage === 'animation' ? (it.approvedFrame?.fileUrl ?? null) : null,
      // אין היום שדה של תמונת סוף בשוט או ברפרנסים
      endImage: null as string | null,
      audio: [] as string[],
      characterImages: [] as string[],
      locationImage: null as string | null,
    };
    return {
      item,
      // בטייס ההערכה היא הגבוהה מבין אורך השוט והאורך שבאמת נשלח למודל
      est: auto && stage === 'animation' ? Math.max(credits, hfVideoCredits(vm.id, duration, res)) : credits,
      model: stage === 'images' ? p.settings.imageModel : (picked?.text ?? vm.id),
      known: stage === 'images' ? !!HF_IMAGE_JOB[p.settings.imageModel] : !picked || !!picked.model,
      sig: artifactOf(item.job, JSON.stringify(item.params), item.prompt, item.feedback, item.startImage, item.references.join('\n')),
    };
  };
}

export function requestHfRun(
  ctx: Ctx,
  projectId: string,
  stage: HfStage,
  scope: HfScope,
  opts: {
    shotIds?: string[];
    variants?: number;
    faces?: boolean;
    model?: string;
    group?: HfGroup;
    faceModel?: string;
    otherModel?: string;
    custom?: boolean;
    resolution?: string;
    faceResolution?: string;
    otherResolution?: string;
    by?: string;
  } = {},
) {
  const p = getProject(ctx.db, projectId);
  if (!p) throw new NotFoundError('פרויקט');
  if (p.settings.generator !== 'higgsfield') throw new GateError('הפרויקט לא מוגדר על היגספילד', 409);
  const group: HfGroup = opts.group === 'faces' || opts.group === 'others' ? opts.group : opts.faces ? 'faces' : 'all';
  const faces = group === 'faces';
  const custom = !!opts.custom || group !== 'all';
  if (custom && stage !== 'animation') throw new GateError('הנפשה מותאמת (פנים / שאר / מודל לבחירה) היא רק בשלב ההנפשה', 400);
  // ליפסינק אין לו מחיר ידוע מראש: רץ רק מהטייס, בתוך התקרה לשוט שהבעלים קבע
  if (stage === 'lipsync' && !ctx.auto) throw new GateError('ליפסינק רץ רק מהטייס, אחרי אישור המחיר לשוט', 409);
  // הנפשה מותאמת (כולל שוטי פנים): הלחיצה על הכפתור עם העלות היא האישור לקרדיטים, גם כשהפרויקט על אנלימיטד.
  // בטייס המסלול והתקרה נבדקים במדיניות ההפקה (guardSpend)
  if (!ctx.auto && !custom && p.settings.hfRoute !== 'credits') throw new GateError('הרצה בלחיצה עובדת במסלול קרדיטים. באנלימיטד — Claude מריץ בדפדפן', 409);
  const model: VideoModelDef | null = checkModel(opts.model);
  const faceModel = checkModel(opts.faceModel);
  const otherModel = checkModel(opts.otherModel);
  const resolution = checkRes(opts.resolution);
  const faceResolution = checkRes(opts.faceResolution);
  const otherResolution = checkRes(opts.otherResolution);
  if ((resolution || faceResolution || otherResolution) && stage !== 'animation') throw new GateError('איכות הנפשה רלוונטית רק בשלב ההנפשה', 400);
  const actor = opts.by || (ctx.auto ? AUTOPILOT_ACTOR : 'אוהד');
  const kind = kindOf(stage);
  return tx(ctx.db, () => {
    const active = ctx.db.prepare("SELECT 1 FROM hf_runs WHERE project_id = ? AND stage = ? AND status IN ('queued','running')").get(projectId, stage);
    if (active) throw new GateError('כבר יש הרצה פעילה בשלב הזה', 409);
    let items = groupItems(ctx, projectId, runnable(ctx, projectId, stage, opts.shotIds), group);
    if (ctx.auto) {
      // שוט שנבחר במפורש נכנס גם כשהוא לא נוצר במודל (צילום אמיתי, ידני) — על זה הטייס לא מוציא קרדיט
      const shots = shotMap(ctx, projectId);
      items = items.filter((i) => shots.get(i.shotId)?.[kind === 'lipsync' ? 'lipsync' : kind]);
    }
    if (!items.length)
      throw new GateError(
        faces
          ? 'אין שוטי פנים עם תמונה מאושרת שמחכים להנפשה'
          : group === 'others'
            ? 'אין שוטים בלי פנים עם תמונה מאושרת שמחכים להנפשה'
            : stage === 'images'
              ? 'אין שוטים שמחכים לתמונה'
              : stage === 'lipsync'
                ? 'אין שוטי ליפסינק עם תמונה מאושרת וקטע קריינות שמחכים'
                : 'אין שוטים עם תמונה מאושרת שמחכים להנפשה',
        409,
      );
    if (scope === 'pilot') items = items.slice(0, 1);
    const variants = Math.max(1, Math.min(4, Math.round(opts.variants ?? 1)));
    const sel: Sel = { model: model?.id, faceModel: faceModel?.id, otherModel: otherModel?.id, resolution, faceResolution, otherResolution };
    const what = faces ? 'הנפשת שוטי פנים' : group === 'others' ? 'הנפשת השוטים בלי פנים' : stage === 'images' ? 'תמונות' : stage === 'lipsync' ? 'ליפסינק' : 'הנפשה';
    const auto = ctx.auto ? livePolicy(ctx, projectId, ctx.autoRun) : null;
    const build = jobBuilder(ctx, projectId, stage, sel, auto?.policy ?? null);
    const jobs = items.map(build);
    const credits = round2(jobs.reduce((a, j) => a + (auto ? j.est : j.item.credits), 0) * variants);
    // פריט מהרצה קודמת שאולי כבר נוצר ועוד לא הגיע, ומבקשים בדיוק אותו — ממשיכים אותו במקום לשלם פעמיים
    const open = unresolvedItems(ctx, projectId, kind);
    const plan = jobs.flatMap((j) =>
      Array.from({ length: variants }, (_, v) => {
        const list = open.get(j.item.shotId) ?? [];
        const same = list.findIndex((r) => itemSig(ctx, r.id) === j.sig);
        return { ...j, variant: v + 1, adopt: same < 0 ? null : list.splice(same, 1)[0] };
      }),
    );
    guardSpend(ctx, projectId, {
      faces: stage === 'animation' && faces,
      lipsync: stage === 'lipsync',
      what: `${what} · ${items.length === 1 ? 'שוט אחד' : `${items.length} שוטים`}`,
      items: plan.map((j) => ({ est: j.adopt ? Math.max(j.est, j.adopt.est_credits) : j.est, model: j.model, kind: kind === 'frame' ? 'frame' : 'clip', reserved: j.adopt ? reservedOf(j.adopt) : 0 })),
    });
    const odd = ctx.auto ? jobs.filter((j) => !j.known) : [];
    if (odd.length)
      throw new GateError(
        `מודל ${stage === 'images' ? 'תמונה' : 'הנפשה'} לא מוכר ב-CLI של היגספילד: ${stage === 'images' ? odd[0].model : odd.map((j) => `שוט ${j.item.shotNumber} (${j.model})`).join(', ')}`,
        409,
        { code: 'model', shots: odd.map((j) => ({ shotId: j.item.shotId, shotNumber: j.item.shotNumber, model: j.model })) },
      );
    const id = uid();
    const at = ts(ctx);
    ctx.db
      .prepare(
        "INSERT INTO hf_runs (id, project_id, stage, scope, status, total, done, credits, error, requested_at, shot_ids, variants, faces, model, shot_group, face_model, other_model, resolution, face_resolution, other_resolution, requested_by, autopilot_run) VALUES (?, ?, ?, ?, 'queued', ?, 0, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
        actor,
        auto?.runId ?? null,
      );
    for (const j of plan) {
      if (j.adopt)
        ctx.db
          .prepare("UPDATE hf_run_items SET run_id = ?, variant = ?, est_credits = MAX(est_credits, ?), model = COALESCE(model, ?), status = CASE WHEN provider_job_id IS NULL THEN 'unknown' ELSE 'submitted' END WHERE id = ?")
          .run(id, j.variant, j.est, j.model || null, j.adopt.id);
      else addItem(ctx, { runId: id, projectId, shotId: j.item.shotId, kind, variant: j.variant, est: j.est, sig: j.sig, model: j.model });
    }
    const short = (m: VideoModelDef | null) => (m ? m.label.split(' · ')[0] : 'לפי השוט');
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
      actor,
      message: `▶ הרצה בהיגספילד (קרדיטים): ${what}${models}${resText} · ${scope === 'pilot' ? 'פיילוט (שוט אחד)' : `${items.length} שוטים`} · ~${credits} קרדיטים`,
      payload: { hfRun: id, stage, scope, credits, faces, group, model: model?.id ?? null, faceModel: faceModel?.id ?? null, otherModel: otherModel?.id ?? null, resolution, faceResolution, otherResolution },
    });
    return map(runRow(ctx, id)!);
  });
}

/** model = המודל שנמסר לעובד: לפיו נספרת ההוצאה בתקרת המשפחה (Seedance / Kling / תמונה) */
function addItem(ctx: Ctx, o: { runId: string; projectId: string; shotId: string; kind: HfItemKind; variant: number; est: number; sig: string; model?: string; status?: 'queued' | 'unknown' }) {
  const id = uid();
  ctx.db
    .prepare('INSERT INTO hf_run_items (id, run_id, project_id, shot_id, kind, variant, status, est_credits, updated_at, model) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, o.runId, o.projectId, o.shotId, o.kind, o.variant, o.status ?? 'queued', o.est, ts(ctx), o.model || null);
  setItemSig(ctx, id, o.sig);
}

/** פרומפט לעריכה של הטייק הקודם: לשמור את כל התמונה ולשנות רק את מה שתוקן */
export function editPrompt(prompt: string) {
  return [
    'EDIT the first reference image (the previous take of this shot). Keep it the same picture: same location, set and its condition, characters, faces, wardrobe, props, framing, light and style.',
    'Change ONLY what the fix below asks for. Target description of the corrected shot:',
    prompt,
  ].join('\n');
}

/**
 * העובד במחשב: הבקשה הבאה + כל מה שצריך כדי להריץ אותה ב-CLI.
 * worker = שם העובד. בלי שם זו הגרסה הישנה: היא לא מדווחת על פריטים, ולכן לא מקבלת הרצות של הטייס.
 */
export function nextHfRun(ctx: Ctx, worker = '') {
  const who = workerName(worker);
  for (;;) {
    const r = ctx.db
      .prepare(
        `SELECT r.* FROM hf_runs r JOIN projects p ON p.id = r.project_id LEFT JOIN autopilot_runs a ON a.id = r.autopilot_run
         WHERE r.status = 'queued' AND p.pipeline_state = 'active' AND (r.autopilot_run IS NULL OR (? = 1 AND a.status IN ('running','waiting')))
         ORDER BY r.requested_at, r.rowid LIMIT 1`,
      )
      .get(who ? 1 : 0) as Row | undefined;
    if (!r) return null;
    try {
      const next = tx(ctx.db, () => claimRun(ctx, r, who));
      if (next) return next;
    } catch (e) {
      // הרצה אחת פגומה לא חוסמת את כל התור
      tx(ctx.db, () => finishRun(ctx, r, 'failed', r.done, `ההרצה לא נבנתה: ${e instanceof Error ? e.message : String(e)}`));
      closeItems(ctx, r.id, 'ההרצה לא נבנתה');
    }
  }
}

export interface HfNextItem {
  id: string;
  shotId: string;
  shotNumber: number;
  kind: HfItemKind;
  status: 'queued' | 'submitted' | 'unknown';
  providerJobId: string | null;
  resultUrl: string | null;
  attempts: number;
  /** מתי הג'וב יכול היה להיווצר לראשונה — נקודת ההתחלה לחיפוש של פריט unknown */
  since: string;
  prompt: string;
  feedback: string;
  job: string;
  params: Record<string, unknown>;
  credits: number;
  resolution?: string;
  references: string[];
  startImage: string | null;
  endImage: string | null;
  /** Intone: קטעי קריינות (--audio), ותמונות הדמות והמיקום (image_references = [דמות, מיקום]) */
  audio: string[];
  characterImages: string[];
  locationImage: string | null;
  /** להעלות כטייק נוסף, בלי להחליף את הקיים */
  variant: boolean;
  /** מספר הטייק */
  variantNo: number;
}

/** לוקח את ההרצה ומחזיר אותה לעובד; null = נלקחה כבר, או שלא נשאר בה מה להריץ (ואז היא נסגרה כאן) */
function claimRun(ctx: Ctx, r: Row, who: string): { run: HfRun & HfRunLimits; project: { id: string; name: string }; items: HfNextItem[] } | null {
  const at = ts(ctx);
  const took = who
    ? ctx.db.prepare("UPDATE hf_runs SET status = 'running', started_at = COALESCE(started_at, ?), beat_at = ? WHERE id = ? AND status = 'queued'").run(at, at, r.id)
    : ctx.db.prepare("UPDATE hf_runs SET status = 'running', started_at = ?, beat_at = NULL WHERE id = ? AND status = 'queued'").run(at, r.id);
  if (!took.changes) return null;
  setRunWorker(ctx, r.id, who);
  const run = map(runRow(ctx, r.id)!);
  const p = getProject(ctx.db, run.projectId)!;
  const shotIds = r.shot_ids ? (JSON.parse(r.shot_ids) as string[]) : undefined;
  const variants = Math.max(1, r.variants || 1);
  const auto = run.autopilotRun ? livePolicy(ctx, run.projectId, run.autopilotRun).policy : null;
  const build = jobBuilder(ctx, run.projectId, run.stage, run, auto);
  ensureItems(ctx, r, run, variants, shotIds, build);
  // מה שכבר הגיע למערכת בזמן שהעובד נעלם
  for (const x of runItems(ctx, run.id)) if (x.status === 'submitted' || x.status === 'unknown' || (x.status === 'queued' && x.attempts)) settle(ctx, x);
  const open = runItems(ctx, run.id).filter((x): x is HfItemRow & { status: HfNextItem['status'] } => x.status === 'queued' || x.status === 'unknown' || x.status === 'submitted');
  const pending = new Map(runnable(ctx, run.projectId, run.stage, shotIds).map((i) => [i.shotId, i]));
  // ג'וב שכבר נשלח ממשיכים לעקוב אחריו גם אם לשוט כבר יש תוצר
  const any = new Map(runnable(ctx, run.projectId, run.stage, open.map((x) => x.shot_id)).map((i) => [i.shotId, i]));
  const items: HfNextItem[] = [];
  for (const x of open) {
    const it = who && x.status === 'submitted' ? any.get(x.shot_id) : pending.get(x.shot_id);
    // נמסר בעבר ולא דווח: אולי נוצר, והעובד יחפש אותו לפני שייצור
    const status = x.status === 'queued' && x.attempts ? 'unknown' : x.status;
    if (status !== x.status) ctx.db.prepare('UPDATE hf_run_items SET status = ? WHERE id = ?').run(status, x.id);
    if (!it) {
      if (status === 'queued') failItem(ctx, x, 'השוט כבר לא מחכה: הוא השתנה, נמחק או קיבל תוצר');
      continue;
    }
    const j = build(it);
    const sig = itemSig(ctx, x.id);
    // אולי נוצר לפי תוכן קודם של השוט: לא יוצרים מעליו — נשאר רשום, ובקשה חדשה תפתח פריט חדש
    if (status === 'unknown' && sig !== null && sig !== j.sig) continue;
    if (status === 'queued' && auto) {
      // משפחה אחרת (Kling ↔ Seedance) נספרת בתקרה אחרת מזו שאושרה, גם כשהיא זולה יותר
      const otherFamily = !!x.model && !!j.model && modelFamily(j.model, x.kind) !== modelFamily(x.model, x.kind);
      const no =
        !j.known || (isOwnerOnlyModel(j.model) && auto.ownerOnlyModels !== 'allow') || otherFamily
          ? `המודל של השוט השתנה (${j.model}) מאז שההרצה אושרה`
          : j.est > x.est_credits + 0.01
            ? 'השוט השתנה מאז שאושרה העלות'
            : '';
      if (no) {
        failItem(ctx, x, no);
        continue;
      }
    }
    handOut(ctx, x, status, who, j, at);
    items.push({
      ...j.item,
      id: x.id,
      status,
      providerJobId: x.provider_job_id,
      resultUrl: x.result_url,
      attempts: x.attempts + 1,
      since: x.submitted_at ?? (status === 'queued' ? at : x.updated_at),
      credits: auto ? x.est_credits : j.item.credits,
      variant: variants > 1 || !!shotIds,
      variantNo: x.variant,
    });
  }
  const done = runItems(ctx, run.id).filter((x) => x.status === 'done').length;
  ctx.db.prepare('UPDATE hf_runs SET done = ? WHERE id = ?').run(done, run.id);
  if (who && !items.length) {
    const left = runItems(ctx, run.id).filter((x) => x.status !== 'done');
    const why = left.find((x) => x.error)?.error || 'לא נשאר מה להריץ';
    finishRun(ctx, r, done ? 'done' : open.some((x) => x.attempts) ? 'failed' : 'cancelled', done, left.length ? why : '');
    return null;
  }
  const now = runRow(ctx, run.id)!;
  return { run: { ...map(now), ...runLimits(ctx, limitsRow(now)) }, project: { id: p.id, name: p.name }, items };
}

/** רישום המסירה. העובד הישן לא ידווח על הפריט — ולכן מרגע המסירה הוא "אולי נוצר", ויצירה חוזרת נספרת פעמיים */
function handOut(ctx: Ctx, x: HfItemRow, status: HfItemRow['status'], who: string, j: { est: number; sig: string; model?: string }, at: string) {
  // היומן סופר את המודל שנמסר בפועל: פריט שעוד לא נוצר מקבל את המודל של עכשיו, ופריט ישן בלי מודל רשום — גם הוא
  if (j.model && (status === 'queued' ? j.model !== x.model : !x.model)) ctx.db.prepare('UPDATE hf_run_items SET model = ? WHERE id = ?').run(j.model, x.id);
  if (who) {
    ctx.db.prepare('UPDATE hf_run_items SET attempts = attempts + 1, updated_at = CASE WHEN ? THEN ? ELSE updated_at END WHERE id = ?').run(status === 'queued' ? 1 : 0, at, x.id);
  } else {
    ctx.db
      .prepare("UPDATE hf_run_items SET status = CASE WHEN provider_job_id IS NULL THEN 'unknown' ELSE 'submitted' END, attempts = attempts + 1, credits = ?, updated_at = ? WHERE id = ?")
      .run(status === 'queued' ? null : round2((x.credits ?? x.est_credits) + j.est), at, x.id);
  }
  setItemSig(ctx, x.id, j.sig);
}

/** הרצה שנרשמה לפני היומן: הפריטים נגזרים ממה שמחכה עכשיו, כמו שהיה */
function ensureItems(ctx: Ctx, r: Row, run: HfRun, variants: number, shotIds: string[] | undefined, build: ReturnType<typeof jobBuilder>) {
  if (runItems(ctx, run.id).length) return;
  const items = groupItems(ctx, run.projectId, runnable(ctx, run.projectId, run.stage, shotIds), run.group).slice(0, Math.ceil(run.total / variants));
  for (const j of items.map(build))
    for (let v = 1; v <= variants; v++)
      addItem(ctx, { runId: run.id, projectId: run.projectId, shotId: j.item.shotId, kind: j.item.kind, variant: v, est: j.est, sig: j.sig, model: j.model, status: r.started_at ? 'unknown' : 'queued' });
}

/** סוגר הרצה ומודיע. ההודעות של הרצה שאוהד לחץ עליה לא משתנות */
function finishRun(ctx: Ctx, r: Row, status: 'done' | 'failed' | 'cancelled', done: number, error: string) {
  ctx.db.prepare('UPDATE hf_runs SET done = ?, status = ?, error = ?, finished_at = ? WHERE id = ?').run(done, status, error.slice(0, 500), ts(ctx), r.id);
  const what = r.stage === 'images' ? 'תמונות' : r.stage === 'lipsync' ? 'קליפי ליפסינק' : 'קליפים';
  emit(ctx, {
    projectId: r.project_id,
    type: 'project.progress',
    actor: 'היגספילד',
    message:
      status === 'done'
        ? `✓ ההרצה בהיגספילד הסתיימה: ${done}/${r.total} ${what} ${r.autopilot_run ? '· הטייס ממשיך לבדיקת איכות' : 'מחכים לאישור שלך'}`
        : status === 'failed'
          ? `✗ ההרצה בהיגספילד נכשלה: ${error.slice(0, 200)}`
          : `ההרצה בהיגספילד בוטלה: ${error.slice(0, 200)}`,
    payload: { hfRun: r.id, status },
  });
}

/** העובד מדווח על ההרצה: סימן חיים (כל פנייה), התקדמות, וסיום. סיום שנשלח שוב לא נרשם פעמיים */
export function reportHfRun(ctx: Ctx, runId: string, body: { done?: number; status?: string; error?: string; claim?: number; items?: unknown }) {
  const refused: Array<{ id: string; code: unknown }> = [];
  const run = tx(ctx.db, () => {
    const r = runRow(ctx, runId);
    if (!r) throw new NotFoundError('הרצה');
    touchRun(ctx, runId, typeof body.claim === 'number' ? body.claim : undefined);
    for (const it of Array.isArray(body.items) ? (body.items as Array<HfItemReport & { id?: string }>) : []) {
      try {
        reportHfItem(ctx, runId, String(it?.id ?? ''), it ?? {});
      } catch (e) {
        if (!(e instanceof GateError)) throw e;
        refused.push({ id: String(it?.id ?? ''), code: e.data?.code ?? e.message });
      }
    }
    const status = body.status === 'done' || body.status === 'failed' ? body.status : null;
    const identified = isIdentifiedRun(ctx, runId);
    const now = runRow(ctx, runId)!;
    const closed = now.status === 'done' || (now.status === 'failed' && status !== 'done');
    if (closed) return now;
    // העובד הישן סופר רק את מה שנמסר לו עכשיו
    const base = runItems(ctx, runId).filter((x) => x.status === 'done').length;
    const said = Math.max(0, Number(body.done ?? 0) || 0);
    const counted = identified ? base : body.done === undefined ? now.done : now.total ? Math.min(now.total, base + said) : said;
    if (!status) {
      ctx.db.prepare('UPDATE hf_runs SET done = ?, error = ? WHERE id = ?').run(counted, String(body.error ?? now.error).slice(0, 500), runId);
      return runRow(ctx, runId)!;
    }
    if (identified) closeItems(ctx, runId, 'לא נוצר');
    else closeOldWorkerItems(ctx, now, counted, String(body.error ?? ''));
    const done = identified ? runItems(ctx, runId).filter((x) => x.status === 'done').length : counted;
    if (now.status === 'cancelled') {
      ctx.db.prepare('UPDATE hf_runs SET done = ? WHERE id = ?').run(done, runId);
      return runRow(ctx, runId)!;
    }
    // "הסתיים" בלי אף תוצר במערכת הוא כישלון (העובד הישן קובע את זה בעצמו)
    const empty = identified && status === 'done' && !done;
    finishRun(ctx, now, empty ? 'failed' : status, done, String(body.error || (empty ? 'אף תוצר לא הגיע למערכת' : (body.error ?? now.error))));
    return runRow(ctx, runId)!;
  });
  return { ...map(run), ...runLimits(ctx, limitsRow(run)), ...(refused.length ? { refused } : {}) };
}
const limitsRow = (r: Row) => ({ id: r.id, project_id: r.project_id, status: r.status as string, autopilot_run: r.autopilot_run ?? null });

/**
 * הגרסה הישנה של העובד מדווחת רק "כמה" ושורת שגיאה לכל שוט. הכל הצליח = הכל נסגר; שגיאה ברורה = לא נוצר;
 * כל השאר (זמן שעבר, רשת, בלי מזהה, בלי שורה) — אולי נוצר, ונשאר רשום.
 */
function closeOldWorkerItems(ctx: Ctx, r: Row, done: number, error: string) {
  const left = runItems(ctx, r.id).filter((x) => x.status !== 'done' && x.status !== 'failed' && !settle(ctx, x));
  if (!left.length) return;
  if (r.total > 0 && done >= r.total) {
    for (const x of left) markDone(ctx, x, null);
    return;
  }
  const numbers = shotMap(ctx, r.project_id);
  const lines = new Map<number, string[]>();
  for (const m of error.matchAll(/שוט (\d+): ([\s\S]*?)(?= · שוט \d+: |$)/g)) lines.set(Number(m[1]), [...(lines.get(Number(m[1])) ?? []), m[2]]);
  for (const x of left) {
    const msg = lines.get(numbers.get(x.shot_id)?.number ?? -1)?.shift() ?? '';
    const sure = !!msg && !AMBIGUOUS.test(msg);
    if (sure && x.credits === null && !x.provider_job_id) failItem(ctx, x, msg);
    // יצירה חוזרת שוודאי נכשלה: נשארת רק היצירה הקודמת, שאולי הצליחה
    else ctx.db.prepare('UPDATE hf_run_items SET credits = ?, error = ? WHERE id = ?').run(sure && x.credits !== null ? round2(Math.max(0, x.credits - x.est_credits)) : x.credits, msg.slice(0, 300), x.id);
  }
}

/** ביטול הרצה: מה שעוד לא נמסר לעובד לא ייווצר; מה שכבר נשלח נשאר רשום וייסגר כשיגיע */
export function cancelHfRun(ctx: Ctx, runId: string) {
  return tx(ctx.db, () => {
    const r = runRow(ctx, runId);
    if (!r) throw new NotFoundError('הרצה');
    if (r.status === 'queued' || r.status === 'running') {
      closeItems(ctx, runId, 'בוטל לפני שנוצר');
      ctx.db.prepare("UPDATE hf_runs SET status = 'cancelled', finished_at = ? WHERE id = ?").run(ts(ctx), runId);
      emit(ctx, { projectId: r.project_id, type: 'project.progress', actor: ctx.config.ownerName, message: 'ההרצה בהיגספילד בוטלה', payload: { hfRun: runId, status: 'cancelled' } });
    }
    return map(runRow(ctx, runId)!);
  });
}

/** הרצה אחת עם כל הפריטים שלה והגבולות שנשארו לה */
export function getHfRun(ctx: Ctx, runId: string): { run: HfRun & HfRunLimits; items: HfRunItem[] } {
  const r = runRow(ctx, runId);
  if (!r) throw new NotFoundError('הרצה');
  return { run: { ...map(r), ...runLimits(ctx, limitsRow(r)) }, items: runItems(ctx, runId).map(itemView) };
}

/** דופק של עובד ההיגספילד: היתרה האחרונה שדיווח, או old-worker — גרסה שלא מזדהה ולכן לא תקבל הרצות של הטייס */
export function hfBeat(ctx: Ctx, worker: string, balance?: unknown, runId?: string) {
  const n = typeof balance === 'number' || (typeof balance === 'string' && balance.trim()) ? Number(balance) : NaN;
  const cur = (ctx.db.prepare("SELECT info FROM worker_beats WHERE name = 'hf'").get() as { info: string } | undefined)?.info ?? '';
  const known = !!workerName(worker) || (!!runId && isIdentifiedRun(ctx, runId));
  beat(ctx, 'hf', Number.isFinite(n) ? `balance:${round2(n)}` : known ? (cur.startsWith('balance:') ? cur : '') : OLD_WORKER);
}
/** שם העובד, או ריק כשהוא לא מזדהה */
const workerName = (v: string) => (v.trim() === OLD_WORKER ? '' : v.trim().slice(0, 60));

const LEASE_MIN = 10;
const OLD_LEASE_MIN = 40;
const MAX_REQUEUE = 2;

/**
 * הרצה שהעובד הפסיק לדווח עליה (נפל, המחשב כבה): חוזרת לתור, עד פעמיים, ואז נכשלת בהודעה ברורה.
 * עובד שמזדהה מדווח כל 20 שניות — 10 דקות שקט. הגרסה הישנה מדווחת רק בין פריטים — 40 דקות, כמו תמיד.
 */
export function requeueStuckHfRuns(ctx: Ctx): number {
  const before = (min: number) => new Date(ctx.now().getTime() - min * 60_000).toISOString();
  const rows = ctx.db.prepare("SELECT * FROM hf_runs WHERE status = 'running' AND COALESCE(beat_at, started_at) < ?").all(before(LEASE_MIN)) as unknown as Row[];
  let n = 0;
  for (const r of rows) {
    if (!isIdentifiedRun(ctx, r.id) && (r.beat_at ?? r.started_at)! >= before(OLD_LEASE_MIN)) continue;
    n++;
    if ((r.requeued ?? 0) < MAX_REQUEUE) ctx.db.prepare("UPDATE hf_runs SET status = 'queued', requeued = requeued + 1 WHERE id = ?").run(r.id);
    else
      tx(ctx.db, () => {
        closeItems(ctx, r.id, 'לא נוצר: העובד במחשב הפסיק לדווח');
        const done = runItems(ctx, r.id).filter((x) => x.status === 'done').length;
        finishRun(ctx, r, 'failed', Math.max(done, isIdentifiedRun(ctx, r.id) ? 0 : r.done), 'העובד במחשב הפסיק לדווח באמצע שלוש פעמים. מה שכבר נשלח להיגספילד נשמר, ובהרצה הבאה ימשיך במקום להיווצר שוב');
      });
  }
  return n;
}
