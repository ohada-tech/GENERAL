/**
 * העובדות שעליהן נשענות השאלות המקדימות והתוכנית: מה נשמר, מה המדיניות בתוקף ומאיפה כל ערך בה,
 * הסרטון הקודם של הלקוח, הקולות המוכרים, וכמה עבודה נשארה. רק קריאה ממסד הנתונים: בלי רשת ובלי LLM.
 */
import {
  CAP_PRESETS,
  autopilotPolicySchema,
  defaultPolicy,
  hfImageCredits,
  hfVideoCredits,
  isCodeMotionShot,
  isFaceShot,
  isGenerativeShot,
  isOwnerOnlyModel,
  knownVideoModel,
  videoModel,
  videoModelForShot,
  type AutopilotPolicy,
  type CapPresetId,
  type DnaDefaults,
  type DnaGenre,
  type Media,
  type Project,
  type ProjectSettings,
} from '@apos/shared';
import { NotFoundError, type Ctx } from '../context.js';
import { parse } from '../db/db.js';
import { currentStoryboard, getProject, listScripts, listShots } from '../db/repo.js';
import { latestMedia } from '../workflow/production.js';
import { dnaDefaults, dnaGenres } from './dna-store.js';
import { FROM, isMotionOnly, noPeople, type Facts, type Option, type PreviousFilm } from './preflight-questions.js';

export type PolicyKey = keyof AutopilotPolicy;
export const POLICY_KEYS = Object.keys(autopilotPolicySchema.shape) as PolicyKey[];
const isPolicyKey = (k: string): k is PolicyKey => (POLICY_KEYS as string[]).includes(k);
const record = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/* ---------- מה נשמר ---------- */

/** שאלה שעלתה מקריאת האפיון */
export interface Gap {
  id: string;
  q: string;
  why: string;
  /** מה המערכת תניח אם לא עונים */
  assume: string;
}

/** הגדרות הפרויקט כפי שהיו בשמירה האחרונה כאן: שינוי ידני אחריה גובר על מה שנשמר */
export interface Snap {
  hfRoute: string;
  elevenVoiceId: string;
  elevenModel: string;
}
export const snapOf = (s: ProjectSettings): Snap => ({ hfRoute: s.hfRoute, elevenVoiceId: s.elevenVoiceId, elevenModel: s.elevenModel });

export interface Stored {
  answers: Record<string, string>;
  gaps: Gap[];
  gapsAt: string | null;
  policy: Partial<AutopilotPolicy>;
  snap: Snap | null;
}

/** ערך מדיניות תקין, או undefined. ערך פגום במסד לא מפיל את הדף ולא הופך לברירת מחדל אחרת */
export function policyValue(key: PolicyKey, raw: unknown): AutopilotPolicy[PolicyKey] | undefined {
  if (raw === undefined || raw === null) return undefined;
  const r = autopilotPolicySchema.shape[key].safeParse(raw);
  return r.success ? r.data : undefined;
}

export function cleanGaps(v: unknown): Gap[] {
  return (Array.isArray(v) ? v : [])
    .map(record)
    .filter((g) => typeof g.id === 'string' && g.id && typeof g.q === 'string' && g.q.trim())
    .map((g) => ({ id: String(g.id), q: String(g.q).trim(), why: String(g.why ?? ''), assume: String(g.assume ?? '') }));
}

export function readStored(ctx: Ctx, projectId: string): Stored {
  const r = ctx.db.prepare('SELECT answers, gaps, gaps_at, policy FROM preflight WHERE project_id = ?').get(projectId) as
    | { answers: string; gaps: string; gaps_at: string | null; policy: string }
    | undefined;
  const answers: Record<string, string> = {};
  for (const [k, v] of Object.entries(record(parse<unknown>(r?.answers ?? '{}', {})))) if (typeof v === 'string' && v) answers[k] = v;
  const raw = record(parse<unknown>(r?.policy ?? '{}', {}));
  const policy: Record<string, unknown> = {};
  for (const k of POLICY_KEYS) {
    const v = policyValue(k, raw[k]);
    if (v !== undefined) policy[k] = v;
  }
  const s = record(raw.$settings);
  const snap = typeof s.hfRoute === 'string' ? { hfRoute: s.hfRoute, elevenVoiceId: String(s.elevenVoiceId ?? ''), elevenModel: String(s.elevenModel ?? '') } : null;
  return { answers, gaps: cleanGaps(parse<unknown>(r?.gaps ?? '[]', [])), gapsAt: r?.gaps_at ?? null, policy: policy as Partial<AutopilotPolicy>, snap };
}

/** מה שנקבע כאן, בלי ערכים שאוהד שינה ידנית בהגדרות הפרויקט אחרי השמירה */
export function reconcile(s: Pick<Stored, 'policy' | 'snap'>, settings: ProjectSettings): Partial<AutopilotPolicy> {
  const out = { ...s.policy };
  if (!s.snap) return out;
  if (settings.hfRoute !== s.snap.hfRoute) delete out.route;
  if (settings.elevenVoiceId !== s.snap.elevenVoiceId) delete out.voiceId;
  if (settings.elevenModel !== s.snap.elevenModel) delete out.voiceModel;
  return out;
}

/* ---------- ברירות המחדל של הסטודיו (מסמכי ה-DNA; ערך פגום אחד לא מבטל את השאר) ---------- */

export const studioDefaults = (ctx: Ctx): DnaDefaults => dnaDefaults(ctx);
export const studioGenres = (ctx: Ctx): DnaGenre[] => dnaGenres(ctx);

/** תשובת סטודיו שנשמרה לפי מזהה השאלה (טקסט) כערך מדיניות */
function looseValue(key: PolicyKey, raw: string): AutopilotPolicy[PolicyKey] | undefined {
  const t = raw.trim();
  if (!t) return undefined;
  const tries: unknown[] = [t, ...(Number.isFinite(Number(t)) ? [Number(t)] : []), ...(t === 'true' || t === 'false' ? [t === 'true'] : []), t.split(',').map((x) => x.trim())];
  for (const v of tries) {
    const ok = policyValue(key, v);
    if (ok !== undefined) return ok;
  }
  return undefined;
}

/* ---------- הסרטון הקודם של הלקוח ---------- */

export const clientKey = (s: string) =>
  s
    .normalize('NFKC')
    .replace(/["'`׳״]/g, '')
    .replace(/[\s_.–—-]+/g, ' ')
    .trim()
    .toLowerCase();

/** הסרטון האחרון שנמסר לאותו לקוח (סבב תיקונים פתוח לא מוחק מסירה שאושרה בשלב) */
export function previousFilm(ctx: Ctx, project: Project): PreviousFilm | null {
  const key = clientKey(project.clientName);
  if (!key) return null;
  const rows = ctx.db
    .prepare(
      `SELECT p.id, p.client_name FROM projects p LEFT JOIN stage_gates g ON g.project_id = p.id AND g.stage = 'delivery'
       WHERE p.id != ? AND (p.delivered_at IS NOT NULL OR g.approved_at IS NOT NULL) ORDER BY COALESCE(p.delivered_at, g.approved_at) DESC, p.created_at DESC`,
    )
    .all(project.id) as Array<{ id: string; client_name: string }>;
  const hit = rows.find((r) => clientKey(r.client_name) === key);
  const p = hit ? getProject(ctx.db, hit.id) : null;
  if (!p) return null;
  const stored = readStored(ctx, p.id);
  const run = ctx.db.prepare("SELECT edl FROM edit_runs WHERE project_id = ? AND status = 'done' ORDER BY finished_at DESC, requested_at DESC LIMIT 1").get(p.id) as { edl: string } | undefined;
  const mode = record(parse<unknown>(run?.edl ?? '', null)).captionMode;
  return {
    projectId: p.id,
    name: p.name,
    brief: p.brief,
    answers: stored.answers,
    policy: reconcile(stored, p.settings),
    captions: mode === 'burn' ? 'on' : mode === 'off' ? 'off' : null,
  };
}

/* ---------- המדיניות בתוקף ---------- */

/** מה עובר מהסרטון הקודם. כסף, תחנות, ויתור על אישור לקוח, מודלים של הבעלים וקול לא עוברים אף פעם */
const CARRY: PolicyKey[] = ['captions', 'versions', 'approver', 'music', 'sfx', 'grade', 'editZoom'];
/** קול נבחר לכל סרטון, ואין לו ברירת מחדל שקטה */
const NOT_STUDIO: PolicyKey[] = ['voiceId', 'voiceModel'];

export const bannedVoices = (studio: DnaDefaults) =>
  (studio.answers['voice.banned'] ?? '')
    .split(/[,;\s]+/)
    .map((x) => x.trim())
    .filter(Boolean);

export interface PolicyLayers {
  policy: AutopilotPolicy;
  base: AutopilotPolicy;
  baseFrom: Partial<Record<PolicyKey, string>>;
  saved: Partial<AutopilotPolicy>;
  /** התקרה לפי סוג הסרטון (ברירת המחדל של התקרה במסלול קרדיטים) */
  capPreset: CapPreset;
}

/* ---------- תקרה לפי סוג הסרטון ---------- */

export interface CapPreset {
  id: CapPresetId;
  credits: number;
  label: string;
  /** ממה נגזרה (סוג, סגנון, Seedance, ליפסינק) */
  why: string;
  /** תקרת ברירת המחדל שהבעלים קבע לסטודיו, אם קבע. התקרה בפועל לא עולה מעליה */
  studioCap: number | null;
}
export const PRESET_FROM = 'לפי סוג הסרטון';
const LIPSYNC = /lip ?-?sync|ליפ ?סינק|ליפסינק|סנכרון שפתיים/i;
const APP = /אפליקצי|\bapp\b|\bsaas\b/i;
const CINEMATIC = /קולנוע|סינמ|cinema/i;
const PRODUCT = /מוצר|ביוטי|קוסמטיק|\bproduct\b|\bbeauty\b/i;

/**
 * התקרה של ההפקה לפי סוג הסרטון והסגנון (החלטת הבעלים, 6.12.2026): מודעה ב-Kling 400, מודעה עם Seedance 750,
 * ליפסינק עם Seedance 800, אפליקציה וקולנוע 1000, מוצר עם דמות 1500. הבעלים משנה לכל פרויקט.
 */
export function capPreset(project: Project, work: Work, answers: Record<string, string>): CapPreset {
  const b = project.brief;
  const kind = `${b.videoType} ${project.name}`;
  const style = b.visualStyle;
  const seedance = work.shots.some((s) => s.seedance);
  const lipsync = work.shots.some((s) => s.lipsync) || LIPSYNC.test(`${kind} ${style} ${b.notes}`);
  const people = !noPeople({ answers, project });
  const id: CapPresetId =
    PRODUCT.test(`${kind} ${style}`) && people
      ? 'product_character'
      : APP.test(`${kind} ${style}`) && CINEMATIC.test(style)
        ? 'app_cinematic'
        : lipsync && seedance
          ? 'lipsync_seedance'
          : seedance
            ? 'ad_seedance'
            : 'ad_kling';
  const why = [
    b.videoType.trim() ? `סוג: ${b.videoType.trim()}` : '',
    style.trim() ? `סגנון: ${style.trim()}` : '',
    seedance ? 'יש שוטים ב-Seedance' : '',
    lipsync ? 'ליפסינק' : '',
    id === 'product_character' ? 'עם דמויות' : '',
  ]
    .filter(Boolean)
    .join(' · ')
    .slice(0, 200);
  return { id, credits: CAP_PRESETS[id].credits, label: CAP_PRESETS[id].label, why, studioCap: null };
}

/** כללי ← סטודיו ← הסרטון הקודם ← הגדרות הפרויקט ← מה שנשמר כאן */
export function policyLayers(ctx: Ctx, project: Project, stored: Stored, studio: DnaDefaults, previous: PreviousFilm | null, work?: Work): PolicyLayers {
  const base = defaultPolicy() as Record<string, unknown>;
  const baseFrom: Partial<Record<PolicyKey, string>> = {};
  const put = (k: PolicyKey, v: unknown, from: string) => {
    const ok = policyValue(k, v);
    if (ok === undefined) return;
    base[k] = ok;
    baseFrom[k] = from;
  };
  for (const k of POLICY_KEYS) {
    if (NOT_STUDIO.includes(k)) continue;
    const id = QUESTION_OF[k];
    const v = policyValue(k, studio.policy[k]) ?? (id ? looseValue(k, studio.answers[id] ?? '') : undefined);
    // אישור להריץ מודל של הבעלים תקף רק להפקה אחת
    if (v === undefined || (k === 'ownerOnlyModels' && v === 'allow')) continue;
    put(k, v, FROM.studio);
  }
  if (previous) {
    for (const k of CARRY) put(k, previous.policy[k], FROM.previous);
    if (previous.captions) put('captions', previous.captions, FROM.previous);
  }
  const s = project.settings;
  if (!s.music) put('music', 'none', FROM.settings);
  if (s.contactName.trim()) put('approver', s.contactName.trim().slice(0, 120), FROM.settings);
  if (s.elevenVoiceId && !bannedVoices(studio).includes(s.elevenVoiceId)) put('voiceId', s.elevenVoiceId, FROM.settings);
  // 'unlimited' הוא גם ברירת המחדל של ההגדרה: מול ברירת מחדל אחרת של הסטודיו הוא נחשב החלטה רק כשמישהו באמת שינה אותו
  const chosenRoute = () => !!ctx.db.prepare(`SELECT 1 FROM events WHERE project_id = ? AND type = 'project.updated' AND payload LIKE '%"hfRoute"%' LIMIT 1`).get(project.id);
  if (s.hfRoute === 'credits' || (base.route !== s.hfRoute && chosenRoute())) put('route', s.hfRoute, FROM.settings);
  const saved = reconcile(stored, s);
  if (saved.voiceId && bannedVoices(studio).includes(saved.voiceId)) delete saved.voiceId;
  // התקרה לפי סוג הסרטון: ברירת המחדל של התקרה רק כשההפקה במסלול קרדיטים (באנלימיטד התקרה נשארת 0 עד שכותבים)
  // תקרה שהבעלים קבע לסטודיו היא גבול: הסוג לא מעלה אותה בשקט (הנמוכה מבין השתיים, והבעלים משנה לפרויקט)
  const studioCap = baseFrom.capCredits === FROM.studio ? (base.capCredits as number) : null;
  const preset = { ...capPreset(project, work ?? workLeft(ctx, project), stored.answers), studioCap };
  if ((saved.route ?? base.route) === 'credits')
    put('capCredits', studioCap !== null ? Math.min(preset.credits, studioCap) : preset.credits, `${PRESET_FROM}: ${preset.label}${studioCap !== null && studioCap < preset.credits ? ' · תקרת הסטודיו' : ''}`);
  return { policy: { ...(base as AutopilotPolicy), ...saved }, base: base as AutopilotPolicy, baseFrom, saved, capPreset: preset };
}

/** מזהה השאלה של כל מפתח מדיניות (כמו שהסטודיו שומר תשובות קבועות) */
const QUESTION_OF: Partial<Record<PolicyKey, string>> = {
  route: 'budget_route_deadline',
  capCredits: 'budget_route_deadline.cap',
  ownerOnlyModels: 'budget_route_deadline.models',
  trust: 'gates_and_client',
  clientApproval: 'gates_and_client.client',
  music: 'music',
  musicBrief: 'music.brief',
  captions: 'market_language_captions',
  versions: 'length_formats.versions',
};

/* ---------- קולות ---------- */

/** קולות מוכרים: של הפרויקט, שאושרו כאן, של הסרטון הקודם ושל פרויקטים אחרונים. בלי מזהים מומצאים */
export function knownVoices(ctx: Ctx, project: Project, previous: PreviousFilm | null, banned: string[]): { voices: Option[]; approvedHere: string } {
  const takes = ctx.db
    .prepare(
      `SELECT m.project_id AS pid, m.params AS params, p.name AS name FROM media m JOIN projects p ON p.id = m.project_id
       WHERE m.kind = 'voiceover' AND m.status = 'approved' ORDER BY m.updated_at DESC LIMIT 60`,
    )
    .all() as Array<{ pid: string; params: string; name: string }>;
  const voiceOf = (params: string) => {
    const v = record(parse<unknown>(params, {})).voiceId;
    return typeof v === 'string' ? v.trim() : '';
  };
  const out = new Map<string, string>();
  const add = (id: string, label: string) => {
    if (id && !banned.includes(id) && !out.has(id)) out.set(id, label);
  };
  const approvedHere = takes.filter((t) => t.pid === project.id).map((t) => voiceOf(t.params)).find((v) => v && !banned.includes(v)) ?? '';
  add(approvedHere, 'הקול שאושר בפרויקט הזה');
  add(project.settings.elevenVoiceId, 'הקול של הפרויקט');
  if (previous) {
    const label = `הקול של הסרטון הקודם של הלקוח (${previous.name})`;
    for (const t of takes) if (t.pid === previous.projectId) add(voiceOf(t.params), label);
    add(previous.policy.voiceId ?? '', label);
    add(getProject(ctx.db, previous.projectId)?.settings.elevenVoiceId ?? '', label);
  }
  for (const t of takes) add(voiceOf(t.params), `קול שאושר ב${t.name}`);
  const others = ctx.db.prepare('SELECT name, settings FROM projects WHERE id != ? ORDER BY updated_at DESC LIMIT 60').all(project.id) as Array<{ name: string; settings: string }>;
  for (const o of others) {
    const v = record(parse<unknown>(o.settings, {})).elevenVoiceId;
    add(typeof v === 'string' ? v.trim() : '', `הקול של ${o.name}`);
  }
  return { voices: [...out].slice(0, 8).map(([id, label]) => ({ id, label })), approvedHere };
}

/* ---------- כמה עבודה נשארה ---------- */

/** אורך שוט ממוצע להערכה, כשעוד אין סטורי בורד */
const AVG_SHOT_SEC = 2.6;
/** כמה מהטייקים עוברים בפעם הראשונה (נמדד על הפרויקטים של הסטודיו) */
const STILL_PASS = 0.3;
const CLIP_PASS = 0.6;
/** עריכה בלבד (תנועה על סטיל): לא דורש חומר מאוהד */
const EDIT_ONLY = /ken ?burns|edit[- ]only|רק בעריכה/i;

export interface ShotWork {
  number: number;
  seconds: number;
  /** צריך תמונה / קליפ ממודל */
  frame: boolean;
  clip: boolean;
  motion: boolean;
  /** חומר שאוהד צריך לספק ועוד לא עלה */
  manual: boolean;
  face: boolean;
  model: string;
  ownerOnly: boolean;
  unknownModel: string;
  /** השוט מתוכנן ל-Seedance (גם אם כבר נוצר) / לליפסינק — לתקרה לפי סוג */
  seedance: boolean;
  lipsync: boolean;
  /** שוט שסומן לליפסינק ועוד אין לו קליפ ליפסינק */
  lipsyncLeft: boolean;
}
export interface Work {
  source: 'storyboard' | 'estimate';
  approved: boolean;
  shots: ShotWork[];
}

const usable = (m: Media | undefined) => !!m && (m.status === 'ready' || m.status === 'approved' || m.status === 'generating');

export function workLeft(ctx: Ctx, project: Project): Work {
  const sb = currentStoryboard(ctx.db, project.id);
  const shots = sb ? listShots(ctx.db, sb.id) : [];
  const fallback = videoModel(project.settings.videoModel).id;
  if (!shots.length) {
    const n = Math.min(60, Math.max(4, Math.round((project.brief.durationSec || 30) / AVG_SHOT_SEC)));
    const motion = isMotionOnly(project.brief);
    return {
      source: 'estimate',
      approved: false,
      shots: Array.from({ length: n }, (_, i) => ({
        number: i + 1,
        seconds: 5,
        frame: !motion,
        clip: !motion,
        motion,
        manual: false,
        face: !motion,
        model: fallback,
        ownerOnly: false,
        unknownModel: '',
        seedance: !motion && isOwnerOnlyModel(fallback),
        lipsync: false,
        lipsyncLeft: false,
      })),
    };
  }
  const { latest } = latestMedia(ctx, project.id);
  return {
    source: 'storyboard',
    approved: sb!.status === 'approved',
    shots: shots.map((s) => {
      const frameHere = usable(latest.get(`frame:${s.id}`));
      const clipHere = usable(latest.get(`clip:${s.id}`));
      const motion = isCodeMotionShot(s);
      const genFrame = isGenerativeShot(s, 'frame');
      const genClip = isGenerativeShot(s, 'clip');
      const clip = genClip && !clipHere;
      const text = s.animationModel.trim();
      return {
        number: s.number,
        seconds: s.durationSec || 5,
        // קליפ שכבר קיים לא צריך תמונה חדשה
        frame: genFrame && !frameHere && !(genClip && clipHere),
        clip,
        motion: motion && !clipHere,
        manual: !motion && !clipHere && ((!genFrame && !frameHere) || (!genClip && !EDIT_ONLY.test(text))),
        face: isFaceShot(s),
        model: videoModelForShot(text, project.settings.videoModel).id,
        ownerOnly: clip && isOwnerOnlyModel(text),
        unknownModel: clip && text && !knownVideoModel(text) ? text : '',
        seedance: genClip && isOwnerOnlyModel(text || project.settings.videoModel),
        lipsync: s.lipsync || (genClip && LIPSYNC.test(`${text} ${s.animationPrompt} ${s.action}`)),
        lipsyncLeft: s.lipsync && !usable(latest.get(`lipsync:${s.id}`)),
      };
    }),
  };
}

/** כמה טייקים בממוצע, כולל חזרות עד המקסימום */
export function expectedTakes(passRate: number, max: number): number {
  let sum = 0;
  let left = 1;
  for (let i = 0; i < Math.max(1, max); i++) {
    sum += left;
    left *= 1 - passRate;
  }
  return sum;
}

export interface Estimate {
  images: { n: number; credits: number; min: number };
  clips: { n: number; credits: number; min: number };
  credits: number;
  min: number;
  /** קליפ בודד שעולה יותר מהמותר לג'וב אחד */
  overJob: number[];
  ownerOnly: number[];
}

/** עלות במסלול קרדיטים: תמונות ב-2K, פנים ב-1080p, והחזרות שהמדיניות מרשה */
export function estimateCredits(work: Work, policy: Pick<AutopilotPolicy, 'shotRetries' | 'ownerOnlyModels' | 'maxJobCredits'>, settings: ProjectSettings): Estimate {
  const stillTakes = expectedTakes(STILL_PASS, policy.shotRetries);
  const clipTakes = expectedTakes(CLIP_PASS, policy.shotRetries);
  const still = hfImageCredits(settings.imageModel);
  const fallback = isOwnerOnlyModel(settings.videoModel) ? 'kling-3.0' : videoModel(settings.videoModel).id;
  const images = { n: 0, credits: 0, min: 0 };
  const clips = { n: 0, credits: 0, min: 0 };
  const overJob: number[] = [];
  for (const s of work.shots) {
    if (s.frame) {
      images.n++;
      images.min += still;
      images.credits += still * stillTakes;
    }
    if (s.clip) {
      const model = s.ownerOnly && policy.ownerOnlyModels === 'replace' ? fallback : s.model;
      const one = hfVideoCredits(model, s.seconds, s.face ? '1080p' : '720p');
      clips.n++;
      clips.min += one;
      clips.credits += one * clipTakes;
      if (one > policy.maxJobCredits) overJob.push(s.number);
    }
  }
  const round = (n: number) => Math.round(n * 100) / 100;
  return {
    images: { n: images.n, credits: round(images.credits), min: round(images.min) },
    clips: { n: clips.n, credits: round(clips.credits), min: round(clips.min) },
    credits: round(images.credits + clips.credits),
    min: round(images.min + clips.min),
    overJob,
    ownerOnly: work.shots.filter((s) => s.ownerOnly).map((s) => s.number),
  };
}

/* ---------- הכול יחד ---------- */

export interface Loaded extends Facts {
  stored: Stored;
  work: Work;
  capPreset: CapPreset;
}

export function loadFacts(ctx: Ctx, projectId: string): Loaded {
  const project = getProject(ctx.db, projectId);
  if (!project) throw new NotFoundError('פרויקט');
  const stored = readStored(ctx, projectId);
  const studio = studioDefaults(ctx);
  const previous = previousFilm(ctx, project);
  const work = workLeft(ctx, project);
  const layers = policyLayers(ctx, project, stored, studio, previous, work);
  const banned = bannedVoices(studio);
  const { voices, approvedHere } = knownVoices(ctx, project, previous, banned);
  const est = estimateCredits(work, layers.policy, project.settings);
  const scripts = listScripts(ctx.db, projectId);
  const take = ctx.db.prepare("SELECT 1 FROM media WHERE project_id = ? AND kind = 'voiceover' AND status = 'approved' LIMIT 1").get(projectId);
  return {
    project,
    stored,
    work,
    answers: stored.answers,
    ...layers,
    studio,
    previous,
    genres: studioGenres(ctx),
    voices,
    bannedVoices: banned,
    voiceChosen: layers.policy.voiceId || approvedHere,
    voiceTake: !!take,
    script: scripts.some((s) => s.status === 'client_approved' || s.status === 'internal_approved') ? 'approved' : scripts.length ? 'draft' : 'none',
    ownerOnlyShots: est.ownerOnly,
    estimate: { credits: est.credits, min: est.min },
  };
}

/* ---------- התקרה שהבעלים ראה ---------- */

/**
 * התקרה הכוללת שהבעלים ראה בפעם האחרונה ששמר את השאלות המקדימות או הפעיל את הטייס בפרויקט.
 * התקרה לפי סוג נגזרת מהאפיון, מהסגנון ומהשוטים — וסשן עם הטוקן יכול לשנות אותם. לכן סשן מפעיל רק עד התקרה הזאת.
 */
const ownerCapKey = (projectId: string) => `autopilot_owner_cap:${projectId}`;
export function ownerCap(ctx: Ctx, projectId: string): number | null {
  const v = (ctx.db.prepare('SELECT value FROM meta WHERE key = ?').get(ownerCapKey(projectId)) as { value: string } | undefined)?.value;
  const n = Number(v);
  return v !== undefined && v.trim() !== '' && Number.isFinite(n) && n >= 0 ? n : null;
}
export function setOwnerCap(ctx: Ctx, projectId: string, credits: number) {
  ctx.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(ownerCapKey(projectId), String(credits));
}

export function projectPolicy(ctx: Ctx, projectId: string): AutopilotPolicy {
  const project = getProject(ctx.db, projectId);
  if (!project) return defaultPolicy();
  return policyLayers(ctx, project, readStored(ctx, projectId), studioDefaults(ctx), previousFilm(ctx, project)).policy;
}
