/**
 * מה נכנס לעריכה מנתוני הפרויקט: שוטים מהסטורי בורד המאושר עם הקליפ / המושן / התמונה של כל אחד,
 * הקריינות המאושרת עם תזמון המילים, המוזיקה, האפקטים, המדיניות והאפיון. רק קריאה ממסד הנתונים.
 * מה שחסר נרשם בעברית (`missing`) — לא מנחשים ולא ממלאים.
 */
import {
  aspectFor,
  editPriors,
  isCalmTone,
  isCodeMotionShot,
  isDialogueShot,
  isEditMoveShot,
  isEndCardShot,
  isGenerativeShot,
  isHebrew,
  isHeroShot,
  focusFromText,
  type EdlBuildInput,
  type EdlShotInput,
  type EdlWord,
  type Media,
  type Shot,
} from '@apos/shared';
import type { Ctx } from '../context.js';
import { currentStoryboard, getProject, listShots } from '../db/repo.js';
import { latestMedia, productionScript, storyboardEditingAfterApproval } from '../workflow/production.js';
import { dnaEdit } from './dna-store.js';
import { projectLogo } from './logo.js';
import { projectPolicy } from './preflight-facts.js';
import { soundEffects } from './sfx.js';

export interface EditInputs {
  input: Omit<EdlBuildInput, 'base' | 'allowedSrc'>;
  missing: string[];
  /** מקורות שמותר להשתמש בהם בעריכה (של הפרויקט, לא נכשלו) */
  allowed: Set<string>;
  /** מה המערכת בוחרת עכשיו לכל שוט, ובמפתחות voice / music */
  srcs: Record<string, string>;
  /** כל השוטים בסטורי בורד (גם מה שלא נכנס) */
  shotIds: string[];
  /** הקריינות בלי תזמון למילים */
  noWords: boolean;
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
const pair = (v: unknown): [number, number] | null =>
  Array.isArray(v) && v.length === 2 && v.every((x) => typeof x === 'number' && Number.isFinite(x) && x >= 0) && (v[1] as number) > (v[0] as number) ? [v[0] as number, v[1] as number] : null;
const point = (v: unknown): [number, number] | null => (Array.isArray(v) && v.length === 2 && v.every((x) => typeof x === 'number' && x >= 0 && x <= 1) ? [v[0] as number, v[1] as number] : null);

/** משך הקובץ: מהעמודה (נמדד) ואם אין — ממה שהעובד דיווח */
export const mediaSec = (m: Media | undefined | null) => (m ? (num(m.durationSec) ?? num(m.params.durationSec) ?? num((m.params.probe as { durationSec?: unknown } | undefined)?.durationSec)) : null);

/** מותר לערוך: אושר, או מוכן ועבר בדיקה (בדיקה לא ודאית היא לא מעבר) */
const usable = (m: Media | undefined): boolean => !!m && m.assetId !== null && (m.status === 'approved' || (m.status === 'ready' && (m.params.qa as { verdict?: string } | undefined)?.verdict === 'pass'));

function words(m: Media): EdlWord[] {
  const raw = m.params.words;
  if (!Array.isArray(raw)) return [];
  const out: EdlWord[] = [];
  for (const w of raw as Array<Record<string, unknown>>) {
    if (!w || typeof w.text !== 'string' || typeof w.start !== 'number' || typeof w.end !== 'number' || !(w.end >= w.start) || w.start < 0) continue;
    out.push({ text: w.text, start: w.start, end: w.end, ...(typeof w.p === 'number' && w.p >= 0 && w.p <= 1 ? { p: w.p } : {}) });
  }
  // סדר זמנים עולה: מילה שחוזרת אחורה בזמן היא שגיאת תזמון, לא מילה
  return out.filter((w, i) => !i || w.start >= out[i - 1]!.start - 1e-6);
}

/** השוטים שההפקה עובדת לפיהם: הסטורי בורד המאושר (או שנפתח לעריכה אחרי אישור) */
function boardShots(ctx: Ctx, projectId: string): Shot[] {
  const sb = currentStoryboard(ctx.db, projectId);
  if (!sb || (sb.status !== 'approved' && !storyboardEditingAfterApproval(ctx, projectId))) return [];
  return listShots(ctx.db, sb.id);
}

export function editInputs(ctx: Ctx, projectId: string): EditInputs {
  const project = getProject(ctx.db, projectId);
  if (!project) throw new Error('project not found');
  const brief = project.brief;
  const policy = projectPolicy(ctx, projectId);
  const priors = editPriors(dnaEdit(ctx));
  const { all, latest } = latestMedia(ctx, projectId);
  const missing: string[] = [];
  const allowed = new Set<string>();
  for (const m of all) if (m.assetId && m.status !== 'failed' && m.status !== 'generating') allowed.add(`media:${m.id}`);
  for (const a of ctx.db.prepare('SELECT id FROM assets WHERE project_id = ?').all(projectId) as Array<{ id: string }>) allowed.add(`asset:${a.id}`);
  const logo = projectLogo(ctx, projectId, project.clientName);
  if (logo) allowed.add(`asset:${logo}`);
  const durations: Record<string, number | null> = {};
  for (const m of all) durations[`media:${m.id}`] = mediaSec(m);

  const shots = boardShots(ctx, projectId);
  if (!shots.length) missing.push('אין סטורי בורד מאושר');
  const scenes = productionScript(ctx, projectId)?.content.scenes ?? [];
  const srcs: Record<string, string> = {};
  const list: EdlShotInput[] = [];
  shots.forEach((s, k) => {
    // שוט ליפסינק: הקליפ אחרי Intone (מאושר / עבר בדיקה) מחליף את קליפ ההנפשה, והקריינות יורדת מתחתיו (דיאלוג)
    const lip = s.lipsync ? latest.get(`lipsync:${s.id}`) : undefined;
    const seg = s.lipsync ? latest.get(`vo_segment:${s.id}`) : undefined;
    // קליפ שנוצר לפני קטע הקריינות הנוכחי נוצר מקול אחר: לא נכנס לסרט
    const lipOk = usable(lip) && (!seg || lip!.createdAt >= seg.createdAt);
    const clip = lipOk ? lip : latest.get(`clip:${s.id}`);
    const frame = latest.get(`frame:${s.id}`);
    const scene = scenes[s.sceneIndex];
    const card = isEndCardShot(s) && k === shots.length - 1;
    const motion = isCodeMotionShot(s);
    const still = isEditMoveShot(s);
    let kind: EdlShotInput['kind'] = motion ? 'motion' : 'clip';
    let m: Media | undefined;
    if (usable(clip)) m = clip!;
    else if (still && usable(frame)) {
      m = frame!;
      kind = 'still';
    } else if (!card) {
      const what = clip && clip.status === 'ready' ? 'הקליפ עוד לא אושר' : motion ? 'המושן בקוד עוד לא נבנה' : still ? 'אין תמונה מאושרת לתנועה בעריכה' : !isGenerativeShot(s, 'clip') ? 'צריך להעלות את החומר המצולם' : 'אין קליפ מאושר';
      missing.push(`שוט ${s.number}: ${what}`);
      return;
    }
    // כרטיס סיום בלי קובץ: המנוע בונה אותו (רקע, לוגו, שורות)
    if (card && !m) kind = 'motion';
    if (card && m && m.kind === 'clip') kind = 'motion';
    const src = m ? `media:${m.id}` : '';
    if (src) srcs[s.id] = src;
    const text = [s.composition, s.shotType].join(' ');
    list.push({
      id: s.id,
      number: s.number,
      narration: s.narration,
      durationSec: s.durationSec,
      sceneIndex: s.sceneIndex,
      kind,
      src,
      sourceSec: kind === 'still' ? null : mediaSec(m),
      fps: num(m?.params.fps),
      window: pair(m?.params.window),
      dialogue: isDialogueShot(s) || lipOk,
      speech: pair(m?.params.speech) ?? (lipOk ? pair(seg?.params.speech) : null),
      ambience: m?.params.ambience === true,
      hero: isHeroShot(s),
      endCard: card,
      editMove: still,
      focus: point(m?.params.focus) ?? focusFromText(text),
      role: scene?.storyRole ?? '',
      movement: s.movement,
      onScreenText: scene?.onScreenText ?? '',
    });
  });

  // קריינות: רק טייק מאושר. בלי תזמון למילים העריכה לא נצמדת לקול (נכשל, וניתן לרנדר בכל זאת בהחלטה)
  let voice: EdlBuildInput['voice'] = null;
  let noWords = false;
  const vo = latest.get('voiceover:');
  if (brief.voiceoverNeeded) {
    if (vo && vo.status === 'approved' && vo.assetId) {
      const ws = words(vo);
      noWords = !ws.length;
      voice = { src: `media:${vo.id}`, words: ws, durationSec: mediaSec(vo) };
      srcs.voice = voice.src;
    } else missing.push(vo && vo.status === 'ready' ? 'הקריינות עוד לא אושרה' : 'אין קריינות מאושרת');
  }

  let music: EdlBuildInput['music'] = null;
  const needMusic = policy.music !== 'none';
  const mu = latest.get('music:');
  if (needMusic) {
    if (mu && mu.status === 'approved' && mu.assetId) {
      const others = all.filter((x) => x.kind === 'music' && x.id !== mu.id && x.assetId && (x.status === 'ready' || x.status === 'approved'));
      music = {
        src: `media:${mu.id}`,
        durationSec: mediaSec(mu),
        startSec: num(mu.params.startSec) ?? 0,
        hitSec: num(mu.params.hitSec),
        licence: typeof mu.params.licence === 'string' ? mu.params.licence : '',
        candidates: others.slice(-6).map((x) => ({ src: `media:${x.id}`, label: `טייק ${x.version}` })),
      };
      srcs.music = music.src;
    } else missing.push(mu && mu.status === 'ready' ? 'המוזיקה עוד לא אושרה' : 'אין מוזיקה מאושרת');
  }

  const sfx = policy.sfx
    ? soundEffects(ctx, projectId)
        .filter((e) => e.status === 'ready' && e.assetId)
        .map((e) => ({ src: `asset:${e.assetId}`, label: e.label, shotId: e.shotId, offsetSec: e.offsetSec }))
    : [];

  const master = aspectFor(brief.aspectRatio).out;
  const variants = [...new Set(policy.versions)]
    .map((a) => ({ id: a.replace(':', 'x').slice(0, 12), ...aspectFor(a).out }))
    .filter((v, i, xs) => (v.w !== master.w || v.h !== master.h) && xs.findIndex((x) => x.w === v.w && x.h === v.h) === i)
    .map((v) => ({ id: v.id, width: v.w, height: v.h }))
    .slice(0, 4);
  const site = brief.website.trim().replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/+$/, '');
  const brandColor = /#[0-9a-f]{6}\b/i.exec(brief.brandColors)?.[0] ?? '';

  return {
    input: {
      projectId,
      title: project.name,
      language: !brief.language.trim() || isHebrew(brief.language) ? 'he' : brief.language.trim().slice(0, 10),
      width: master.w,
      height: master.h,
      shots: list,
      voice,
      music,
      sfx,
      // auto = רק כשביקשו (קובץ SRT יוצא תמיד)
      captions: policy.captions === 'on' ? 'burn' : 'off',
      endCard: { lines: [brief.cta, site].map((l) => l.trim()).filter(Boolean).slice(0, 3), logo: logo ? `asset:${logo}` : '' },
      grade: policy.grade,
      editZoom: policy.editZoom,
      variants,
      brandColor,
      targetSec: brief.durationSec ?? null,
      calm: isCalmTone(`${brief.tone} ${brief.visualStyle}`),
      needMusic,
      needEndCard: true,
      priors,
      durations,
    },
    missing,
    allowed,
    srcs,
    shotIds: shots.map((s) => s.id),
    noWords,
  };
}
