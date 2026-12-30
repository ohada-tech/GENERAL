import { recordFeedback, type LessonArea } from '../services/learning.js';
import { activeRunPolicy, autopilotActive } from '../services/autopilot/active.js';
import { lastHfRun } from '../services/hf-runs.js';
/**
 * הפקה אוטומטית (שלבים 05–09): כל שלב מתחיל רק מאישור מפורש של המשתמש —
 * אישור השלב הקודם (כשמופעל "המשך אוטומטי") או לחיצה על "הפעל". לפני כל הפעלה
 * מחושבת עלות משוערת ונבדקת מול תקרת התקציב של הפרויקט.
 */
import { hfImageCredits, hfVideoCredits,
  detectEngineFromBytes,
  edlSchema,
  edlSources,
  aspectFor,
  clipDuration,
  creditsToUsd,
  imageModel,
  isCodeMotionShot,
  isGenerativeShot,
  KIE_USD_PER_CREDIT,
  MUSIC,
  ttsModelFor,
  kieVideoModel,
  videoModelForShot,
  type CostEstimate,
  type Media,
  type MediaKind,
  type Project,
  type Shot,
} from '@apos/shared';
import fs from 'node:fs';
import path from 'node:path';
import { GateError, NotFoundError, type Ctx } from '../context.js';
import { json, parse, tx, uid } from '../db/db.js';
import { currentStoryboard, getAssetRow, getMedia, getProject, getShot, listGates, listMedia, listScripts, listShots } from '../db/repo.js';
import { emit } from './events.js';
import { enqueueJob } from './queue.js';

export const PRODUCTION_STAGES = ['images', 'animation', 'audio', 'editing', 'delivery'] as const;
export type ProductionStage = (typeof PRODUCTION_STAGES)[number];

const JOB_FOR: Record<'frame' | 'clip' | 'voiceover' | 'music' | 'final', 'frame.generate' | 'clip.generate' | 'voiceover.generate' | 'music.generate' | 'edit.render'> = {
  frame: 'frame.generate',
  clip: 'clip.generate',
  voiceover: 'voiceover.generate',
  music: 'music.generate',
  final: 'edit.render',
};

const STAGE_KINDS: Record<ProductionStage, MediaKind[]> = {
  images: ['frame'],
  animation: ['clip'],
  audio: ['voiceover', 'music'],
  editing: ['final'],
  delivery: [],
};

/** השלב שהתוצר שייך אליו. ליפסינק וקטע קריינות לא שייכים לשלב הפקה (הטייס מנהל אותם בשלב "ליפסינק" משלו) */
export const stageOfKind = (kind: MediaKind): ProductionStage | null => (Object.keys(STAGE_KINDS) as ProductionStage[]).find((s) => STAGE_KINDS[s].includes(kind)) ?? null;

const ts = (ctx: Ctx) => ctx.now().toISOString();

/** הגרסה הבאה של פריט (סוג + שוט): גם גרסה של טייק שנמחק לא חוזרת, כדי שהיסטוריה והערות על "vN" לא יתבלבלו */
function nextVersion(ctx: Ctx, projectId: string, kind: MediaKind, shotId: string | null): number {
  const r = ctx.db
    .prepare(
      `SELECT MAX(v) AS v FROM (
         SELECT MAX(version) AS v FROM media WHERE project_id = ? AND kind = ? AND COALESCE(shot_id, '') = ?
         UNION ALL SELECT MAX(version) FROM deleted_media WHERE project_id = ? AND kind = ? AND COALESCE(shot_id, '') = ?)`,
    )
    .get(projectId, kind, shotId ?? '', projectId, kind, shotId ?? '') as { v: number | null };
  return (r?.v ?? 0) + 1;
}

function mustProject(ctx: Ctx, id: string) {
  const p = getProject(ctx.db, id);
  if (!p) throw new NotFoundError('פרויקט');
  return p;
}

/** הגרסה האחרונה של כל פריט (לפי שוט / סוג) — מה שמוצג ונבדק לאישור. */
export function latestMedia(ctx: Ctx, projectId: string) {
  const all = listMedia(ctx.db, projectId);
  const latest = new Map<string, Media>();
  // טייק אוטומטי שנכנס לצד פריט מאושר לא מחליף אותו בתצוגה — עד שבוחרים בו או שהאישור מתבטל
  const approved = new Set(all.filter((m) => m.status === 'approved').map((m) => m.id));
  const aside = (m: Media) => approved.has((m.params as { besideApproved?: string }).besideApproved ?? '');
  for (const m of all) {
    if (aside(m)) continue;
    const key = `${m.kind}:${m.shotId ?? ''}`;
    const cur = latest.get(key);
    if (!cur || m.version > cur.version) latest.set(key, m);
  }
  // טייק שנבחר בהשוואה מוצג במקום החדש ביותר — עד שעולה טייק חדש אחריו
  for (const m of all) {
    const at = (m.params as { pickedAt?: string }).pickedAt;
    if (!at) continue;
    const key = `${m.kind}:${m.shotId ?? ''}`;
    const newer = all.some((x) => `${x.kind}:${x.shotId ?? ''}` === key && x.createdAt > at && !aside(x));
    const cur = latest.get(key)!;
    const curAt = (cur.params as { pickedAt?: string }).pickedAt;
    if (!newer && (!curAt || at > curAt || cur.id === m.id)) latest.set(key, m);
  }
  return { all, latest };
}

/**
 * התסריט שההפקה עובדת לפיו — מקום אחד לקריינות, לסאונד ולעריכה: זה שעליו נבנה הסטורי בורד הנוכחי (אם אושר פנימית או ע"י הלקוח),
 * כדי שלא יקריאו גרסה אחת ויראו גרסה אחרת. אין סטורי בורד כזה — התסריט שהלקוח אישר.
 */
export function productionScript(ctx: Ctx, projectId: string) {
  const all = listScripts(ctx.db, projectId);
  const sb = currentStoryboard(ctx.db, projectId);
  const built = sb ? all.find((s) => s.id === sb.scriptVersionId && (s.status === 'client_approved' || s.status === 'internal_approved')) : null;
  const client = built ?? all.find((s) => s.status === 'client_approved') ?? null;
  if (client) return client;
  // הבעלים בחר בהפקה הזאת להמשיך על אישור פנימי, בלי לחכות ללקוח
  if (activeRunPolicy(ctx, projectId)?.clientApproval === 'skip') return all.find((s) => s.status === 'internal_approved') ?? null;
  return null;
}

const NO_LINE = new Set(['', '—', '-', '–']);
const spoken = (xs: string[]) => xs.map((x) => (x ?? '').trim()).filter((x) => !NO_LINE.has(x));
const sameWords = (a: string, b: string) => {
  const w = (x: string) => (x.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(' ');
  return w(a) === w(b);
};

/** הקריינות כמו שהיא מחולקת לשוטים: שורה לכל סצנה, לפי סדר השוטים */
function boardNarration(shots: Shot[]): string {
  const rows: Array<{ scene: number; parts: string[] }> = [];
  for (const s of shots) {
    const [line] = spoken([s.narration]);
    if (!line) continue;
    const last = rows[rows.length - 1];
    if (last && last.scene === s.sceneIndex) last.parts.push(line);
    else rows.push({ scene: s.sceneIndex, parts: [line] });
  }
  return rows.map((r) => r.parts.join(' ')).join('\n');
}

/** אוהד ערך קריינות בסטורי בורד הזה, וההקלטה נלקחת ממנו (הסימון נשמר באירוע של העריכה) */
export function voiceFollowsBoard(ctx: Ctx, projectId: string, storyboardId: string): boolean {
  return !!ctx.db
    .prepare("SELECT 1 FROM events WHERE project_id = ? AND type = 'shot.updated' AND json_extract(payload, '$.voiceBoard') = ? LIMIT 1")
    .get(projectId, storyboardId);
}

/**
 * לפני עריכת קריינות בשוט: האם ההקלטה יכולה לעבור לסטורי בורד. רק כשהשוטים מכילים בדיוק את המילים של התסריט,
 * אחרת (קריינות חלקית בשוטים) ההקלטה הייתה מאבדת משפטים.
 */
export function boardCarriesNarration(ctx: Ctx, projectId: string): boolean {
  const sb = currentStoryboard(ctx.db, projectId);
  const script = productionScript(ctx, projectId);
  if (!sb || !script || sb.scriptVersionId !== script.id) return false;
  if (voiceFollowsBoard(ctx, projectId, sb.id)) return true;
  return sameWords(spoken(script.content.scenes.map((x) => x.narration)).join('\n'), boardNarration(listShots(ctx.db, sb.id)));
}

/** הקריינות של ההפקה: מהתסריט שלה, ואם אוהד ערך אותה בסטורי בורד — הנוסח הערוך. null = אין תסריט להפקה */
export function productionNarration(ctx: Ctx, projectId: string): string | null {
  const script = productionScript(ctx, projectId);
  if (!script) return null;
  const sb = currentStoryboard(ctx.db, projectId);
  if (sb && sb.scriptVersionId === script.id && voiceFollowsBoard(ctx, projectId, sb.id)) return boardNarration(listShots(ctx.db, sb.id));
  return spoken(script.content.scenes.map((x) => x.narration)).join('\n');
}

/** הסטורי בורד הנוכחי נפתח לעריכה אחרי שכבר אושר (לא גרסה חדשה) — מה שנוצר בהפקה נשאר בתוקף */
export function storyboardEditingAfterApproval(ctx: Ctx, projectId: string): boolean {
  const sb = currentStoryboard(ctx.db, projectId);
  if (!sb || sb.status !== 'draft') return false;
  return !!ctx.db
    .prepare("SELECT 1 FROM events WHERE project_id = ? AND type = 'storyboard.reopened' AND json_extract(payload, '$.storyboardId') = ? LIMIT 1")
    .get(projectId, sb.id);
}

/** החתימה הוויזואלית של שוט: אם היא לא השתנתה, התמונה שנוצרה לו עדיין נכונה */
export function frameSignature(shot: Shot) {
  return shotPrompt(shot);
}

/**
 * שוטים שהתמונה הנוכחית שלהם כבר לא תואמת לשוט (שונה בעריכה אחרי אישור, למשל ב"תיקון" של Claude).
 * התמונה החדשה נוצרת רק ב"סגור עריכה" — עד אז מסמנים אותם כדי שלא ייראה שהתיקון "לא קרה".
 */
export function outdatedFrameShots(ctx: Ctx, projectId: string): Set<string> {
  const out = new Set<string>();
  const sb = currentStoryboard(ctx.db, projectId);
  if (!sb || sb.status !== 'draft') return out;
  const row = ctx.db
    .prepare(
      "SELECT payload FROM events WHERE project_id = ? AND type = 'storyboard.reopened' AND json_extract(payload, '$.storyboardId') = ? ORDER BY created_at DESC LIMIT 1",
    )
    .get(projectId, sb.id) as { payload: string } | undefined;
  // בלי "נפתח מחדש" אין צילום מצב — אבל טייק שיודע מאיזה שוט הוא נוצר עדיין מושווה אליו
  const snapshot = (row ? (JSON.parse(row.payload).snapshot ?? {}) : {}) as Record<string, string>;
  const { latest } = latestMedia(ctx, projectId);
  for (const s of listShots(ctx.db, sb.id)) {
    const m = latest.get(`frame:${s.id}`);
    if (!m || m.status === 'failed' || m.status === 'rejected') continue;
    const sig = frameSignature(s);
    const madeFor = (m.params as { shotSignature?: string | null }).shotSignature;
    const stale = madeFor ? madeFor !== sig : snapshot[s.id] !== undefined && snapshot[s.id] !== sig;
    if (stale) out.add(s.id);
  }
  return out;
}

/**
 * שוטים עם הערת תיקון שכבר נוצרה להם תמונה חדשה אחרי ההערה (למשל ב-Claude Code במחשב, בלי עבודת התיקון של השרת).
 * ההערה טופלה בפועל — היא לא חוסמת את "סגור עריכה" ואת אישור התמונות.
 */
export function handledRevisionShots(ctx: Ctx, projectId: string): Set<string> {
  const out = new Set<string>();
  const sb = currentStoryboard(ctx.db, projectId);
  if (!sb) return out;
  const pending = listShots(ctx.db, sb.id).filter((s) => s.approval === 'needs_revision');
  if (!pending.length) return out;
  const { latest } = latestMedia(ctx, projectId);
  const noteAt = ctx.db.prepare(
    "SELECT MAX(created_at) AS at FROM events WHERE project_id = ? AND type = 'shot.revision_requested' AND json_extract(payload, '$.shotId') = ?",
  );
  for (const s of pending) {
    const m = latest.get(`frame:${s.id}`);
    if (!m || (m.status !== 'ready' && m.status !== 'approved')) continue;
    const at = (noteAt.get(projectId, s.id) as { at: string | null } | undefined)?.at ?? s.updatedAt;
    if (m.createdAt > at) out.add(s.id);
  }
  return out;
}

/**
 * שוטים בסטורי בורד בטיוטה שהתמונה שלהם היא תמונה שהועלתה לשוט (previewAssetId, בלי טייק של הפקה),
 * והשוט תוקן אחרי שהיא הועלתה — Claude שינה אותו לפי הערה, או שהפרומפט/התיאור נערכו. התמונה כבר לא מראה את השוט.
 */
const NON_VISUAL_FIELDS = new Set(['previewAssetId', 'narration', 'durationSec']);
export function stalePreviewShots(ctx: Ctx, projectId: string): Set<string> {
  const out = new Set<string>();
  const sb = currentStoryboard(ctx.db, projectId);
  if (!sb || sb.status !== 'draft') return out;
  const { latest } = latestMedia(ctx, projectId);
  const changedAfter = ctx.db.prepare(
    "SELECT type, payload, created_at FROM events WHERE project_id = ? AND type IN ('shot.revised','shot.updated') AND json_extract(payload, '$.shotId') = ? AND created_at > ?",
  );
  // אוהד אישר את השוט אחרי השינוי — הוא ראה את התמונה עם התיאור החדש וקיבל אותה, אז היא לא "ישנה"
  const lastApproved = ctx.db.prepare(
    "SELECT MAX(created_at) AS at FROM events WHERE project_id = ? AND type = 'shot.approved' AND json_extract(payload, '$.shotId') = ?",
  );
  const lastAttach = ctx.db.prepare(
    "SELECT MAX(e.created_at) AS at FROM events e, json_each(e.payload, '$.changed') c WHERE e.project_id = ? AND e.type = 'shot.updated' AND json_extract(e.payload, '$.shotId') = ? AND c.value = 'previewAssetId'",
  );
  for (const s of listShots(ctx.db, sb.id)) {
    if (!s.previewAssetId) continue;
    const m = latest.get(`frame:${s.id}`);
    if (m && m.status !== 'failed' && m.status !== 'rejected') continue; // יש טייק — outdatedFrameShots מטפל
    const asset = ctx.db.prepare('SELECT created_at FROM assets WHERE id = ?').get(s.previewAssetId) as { created_at: string } | undefined;
    if (!asset) continue;
    // מתי התמונה הוצמדה לשוט: תמונה שהועלתה קודם וחוברה אחרי עדכון השוט נוצרה בשבילו, והיא לא "ישנה"
    const attached = (lastAttach.get(projectId, s.id) as { at: string | null } | undefined)?.at ?? null;
    const since = attached && attached > asset.created_at ? attached : asset.created_at;
    const rows = changedAfter.all(projectId, s.id, since) as Array<{ type: string; payload: string; created_at: string }>;
    const visual = rows.filter((r) => {
      if (r.type === 'shot.revised') return true;
      // אירועים ישנים בלי "changed" לא אומרים מה השתנה באמת — לא מסמנים לפיהם
      const changed = (JSON.parse(r.payload).changed ?? []) as string[];
      return changed.some((f) => !NON_VISUAL_FIELDS.has(f));
    });
    if (!visual.length) continue;
    const lastChange = visual.reduce((a, r) => (r.created_at > a ? r.created_at : a), '');
    const approvedAt = (lastApproved.get(projectId, s.id) as { at: string | null } | undefined)?.at ?? null;
    if (approvedAt && approvedAt > lastChange) continue;
    out.add(s.id);
  }
  return out;
}

function approvedShots(ctx: Ctx, projectId: string): Shot[] {
  const sb = currentStoryboard(ctx.db, projectId);
  if (!sb) return [];
  if (sb.status !== 'approved' && !storyboardEditingAfterApproval(ctx, projectId)) return [];
  return listShots(ctx.db, sb.id);
}

function narrationText(ctx: Ctx, projectId: string) {
  return productionNarration(ctx, projectId) ?? '';
}

/** אילו פריטים ייווצרו בשלב, ובכמה קרדיטים (לפני שמשלמים). */
export function planStage(ctx: Ctx, project: Project, stage: ProductionStage) {
  const shots = approvedShots(ctx, project.id);
  const items: Array<{ kind: MediaKind; shotId: string | null; credits: number; label: string; hfCredits?: number }> = [];
  const external = project.settings.generator === 'higgsfield';
  if (external && (stage === 'images' || stage === 'animation')) {
    // credits = KIE (אין); hfCredits = כמה זה היה עולה בקרדיטים בהיגספילד (באנלימיטד: 0 בפועל)
    for (const s of shots)
      items.push({
        kind: stage === 'images' ? 'frame' : 'clip',
        shotId: s.id,
        credits: 0,
        label: stage === 'images' ? 'תמונה · Higgsfield' : 'קליפ · Higgsfield',
        hfCredits: !isGenerativeShot(s, stage === 'images' ? 'frame' : 'clip')
          ? 0
          : stage === 'images'
            ? hfImageCredits(project.settings.imageModel)
            : hfVideoCredits(videoModelForShot(s.animationModel, project.settings.videoModel).id, s.durationSec || 5),
      });
    return items;
  }
  if (stage === 'images') {
    const m = imageModel(project.settings.imageModel);
    for (const s of shots) items.push({ kind: 'frame', shotId: s.id, credits: m.credits, label: `תמונה · ${m.label.split(' · ')[0]}` });
  } else if (stage === 'animation') {
    for (const s of shots) {
      const vm = kieVideoModel(videoModelForShot(s.animationModel, project.settings.videoModel));
      const dur = clipDuration(vm, s.durationSec || 5);
      items.push({ kind: 'clip', shotId: s.id, credits: vm.creditsPerSec * dur, label: `קליפ · ${vm.label.split(' · ')[0]}` });
    }
  } else if (stage === 'audio' && project.settings.audioProvider === 'elevenlabs') {
    const text = narrationText(ctx, project.id);
    if (project.brief.voiceoverNeeded && text) items.push({ kind: 'voiceover', shotId: null, credits: 0, label: 'קריינות · ElevenLabs' });
    if (project.settings.music) items.push({ kind: 'music', shotId: null, credits: 0, label: 'מוזיקה · ElevenLabs' });
  } else if (stage === 'audio') {
    const text = narrationText(ctx, project.id);
    if (project.brief.voiceoverNeeded && text) {
      const tts = ttsModelFor(project.brief.language);
      items.push({ kind: 'voiceover', shotId: null, credits: Math.ceil((text.length / 1000) * tts.creditsPer1000), label: 'קריינות · ElevenLabs' });
    }
    if (project.settings.music) items.push({ kind: 'music', shotId: null, credits: MUSIC.credits, label: 'מוזיקה · Suno' });
  } else if (stage === 'editing') {
    items.push({ kind: 'final', shotId: null, credits: 0, label: 'עריכה אוטומטית (בשרת, ללא עלות)' });
  }
  return items;
}

export function estimate(items: ReturnType<typeof planStage>): CostEstimate {
  const byLabel = new Map<string, { label: string; count: number; credits: number }>();
  for (const it of items) {
    const cur = byLabel.get(it.label) ?? { label: it.label, count: 0, credits: 0 };
    cur.count++;
    cur.credits += it.credits;
    byLabel.set(it.label, cur);
  }
  const credits = items.reduce((a, b) => a + b.credits, 0);
  return { lines: [...byLabel.values()], credits, usd: creditsToUsd(credits) };
}

/** הוצאה עד כה: עלות בפועל כשידועה, אחרת ההערכה ששמרנו בזמן ההפעלה. */
export function spentCredits(ctx: Ctx, projectId: string) {
  const r = ctx.db
    .prepare(
      "SELECT COALESCE(SUM(COALESCE(cost_credits, json_extract(params, '$.estCredits'), 0)), 0) AS c FROM media WHERE project_id = ? AND status != 'failed'",
    )
    .get(projectId) as { c: number };
  // טייקים שנמחקו מהסטורי בורד: הכסף כבר יצא, ונשאר בתקרה
  const gone = ctx.db.prepare('SELECT COALESCE(SUM(spent_credits), 0) AS c FROM deleted_media WHERE project_id = ?').get(projectId) as { c: number };
  return Number(r?.c ?? 0) + Number(gone?.c ?? 0);
}

function checkBudget(ctx: Ctx, project: Project, newCredits: number) {
  const budgetCredits = project.settings.budgetUsd / KIE_USD_PER_CREDIT;
  const spent = spentCredits(ctx, project.id);
  if (spent + newCredits > budgetCredits + 1e-6) {
    throw new GateError(
      `חריגה מתקרת התקציב של הפרויקט ($${project.settings.budgetUsd}): כבר נוצל ~$${creditsToUsd(spent)}, והפעולה תעלה ~$${creditsToUsd(newCredits)}. הגדל את התקרה בהגדרות הפרויקט כדי להמשיך.`,
    );
  }
}

const isExternal = (project: Project, kind: MediaKind) =>
  kind === 'lipsync' || (project.settings.generator === 'higgsfield' && (kind === 'frame' || kind === 'clip'));

function requireKie(ctx: Ctx, stage: ProductionStage, project?: Project) {
  if (project?.settings.generator === 'higgsfield' && (stage === 'images' || stage === 'animation')) return;
  if (stage === 'audio' && project?.settings.audioProvider === 'elevenlabs') {
    if (!ctx.providers.voice?.isConfigured()) throw new GateError('ElevenLabs לא מחובר — הדבק מפתח ב"מפתחות" בסרגל העליון (או העלה קריינות ומוזיקה ידנית).');
    if (!project.settings.elevenVoiceId) throw new GateError('לא נבחר קול ElevenLabs — בחר קול בהגדרות הפרויקט.');
    return;
  }
  if (stage !== 'editing' && stage !== 'delivery' && !ctx.providers.media.isConfigured()) {
    throw new GateError('KIE לא מחובר — חבר מפתח KIE ב"מפתחות" בסרגל העליון כדי ליצור תמונות, וידאו וסאונד.');
  }
}

function gateApproved(ctx: Ctx, projectId: string, stage: string) {
  return !!listGates(ctx.db, projectId)[stage]?.approvedAt;
}

/** תנאי קדם לכל שלב — כדי ששום יצירה בתשלום לא תרוץ לפני אישור השלב שלפניה. */
function assertPrereq(ctx: Ctx, project: Project, stage: ProductionStage) {
  if (stage === 'images') {
    const sb = currentStoryboard(ctx.db, project.id);
    if (!sb || sb.status !== 'approved') throw new GateError('יש לאשר את הסטורי בורד לפני יצירת תמונות');
    return;
  }
  const prev = PRODUCTION_STAGES[PRODUCTION_STAGES.indexOf(stage) - 1];
  if (!gateApproved(ctx, project.id, prev)) throw new GateError(`יש לאשר את "${STAGE_HE[prev]}" לפני "${STAGE_HE[stage]}"`);
}

const STAGE_HE: Record<ProductionStage, string> = {
  images: 'תמונות הסטורי בורד',
  animation: 'הנפשה',
  audio: 'קריינות',
  editing: 'הסרטון הסופי',
  delivery: 'מסירה',
};

function shotPrompt(shot: Shot) {
  const f = shot;
  return [f.imagePrompt || f.action, f.consistencyNotes ? `Consistency: ${f.consistencyNotes}` : ''].filter(Boolean).join('\n');
}

/** יצירת פריט מדיה חדש + משימה. גרסה = הגרסה האחרונה של אותו פריט + 1. */
function createItem(
  ctx: Ctx,
  project: Project,
  it: { kind: MediaKind; shotId: string | null; credits: number },
  extra: { prompt?: string; params?: Record<string, unknown>; note?: string; actor: string },
) {
  const version = nextVersion(ctx, project.id, it.kind, it.shotId);
  const id = uid();
  const shot = it.shotId ? getShot(ctx.db, it.shotId) : null;
  const prompt = extra.prompt ?? (it.kind === 'frame' && shot ? shotPrompt(shot) : it.kind === 'clip' && shot ? shot.animationPrompt || shot.action : '');
  ctx.db
    .prepare(
      `INSERT INTO media (id, project_id, shot_id, kind, version, status, provider, model, prompt, params, note, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'generating', ?, '', ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      project.id,
      it.shotId,
      it.kind,
      version,
      it.kind === 'final' ? 'ffmpeg' : 'kie',
      prompt,
      // shotSignature: התמונה נוצרה מהשוט כפי שהוא עכשיו — כדי שלא תסומן "ישנה" ולא תידחה בסגירת העריכה
      json({
        estCredits: it.credits,
        ...(it.kind === 'frame' && shot && extra.prompt === undefined ? { shotSignature: frameSignature(shot) } : {}),
        ...(extra.params ?? {}),
      }),
      extra.note ?? '',
      ts(ctx),
      ts(ctx),
    );
  enqueueJob(ctx, {
    projectId: project.id,
    type: JOB_FOR[it.kind as keyof typeof JOB_FOR],
    payload: { mediaId: id, shotId: it.shotId },
    idempotencyKey: `${JOB_FOR[it.kind as keyof typeof JOB_FOR]}:media:${id}`,
    actor: extra.actor,
  });
  return id;
}

/** הפעלת שלב: יוצר את כל הפריטים החסרים (פריט שכבר קיים ולא נכשל — לא נוצר שוב). */
export function startStage(ctx: Ctx, projectId: string, stage: ProductionStage, actor = ctx.config.ownerName) {
  const project = mustProject(ctx, projectId);
  if (project.pipelineState === 'stopped') throw new GateError('ה-Pipeline עצור — הפעל אותו מחדש קודם');
  assertPrereq(ctx, project, stage);
  if (stage === 'delivery') throw new GateError('שלב המסירה לא מייצר תוצרים — אשר את הסרטון הסופי');
  requireKie(ctx, stage, project);
  if (project.settings.generator === 'higgsfield' && (stage === 'images' || stage === 'animation')) {
    // הייצור מתבצע מחוץ למערכת (Claude ב-Higgsfield או העלאה ידנית) — רק מסמנים שהשלב פתוח
    const { latest } = latestMedia(ctx, projectId);
    const waiting = planStage(ctx, project, stage).filter((it) => {
      const cur = latest.get(`${it.kind}:${it.shotId ?? ''}`);
      return !cur || cur.status === 'failed' || cur.status === 'rejected';
    }).length;
    return tx(ctx.db, () => {
      ctx.db
        .prepare(
          `INSERT INTO stage_gates (project_id, stage, started_at) VALUES (?, ?, ?)
           ON CONFLICT(project_id, stage) DO UPDATE SET started_at = excluded.started_at,
             approved_at = CASE WHEN ? > 0 THEN NULL ELSE approved_at END,
             approved_by = CASE WHEN ? > 0 THEN NULL ELSE approved_by END`,
        )
        .run(projectId, stage, ts(ctx), waiting, waiting);
      emit(ctx, {
        projectId,
        type: 'stage.awaiting_external',
        actor,
        message: `שלב "${STAGE_HE[stage]}" פתוח: ${waiting} שוטים מחכים ל-Higgsfield`,
        payload: { stage, waiting },
      });
      return { stage, created: 0, external: true, waiting, estimate: estimate([]) };
    });
  }
  const { latest } = latestMedia(ctx, projectId);
  const items = planStage(ctx, project, stage).filter((it) => {
    const cur = latest.get(`${it.kind}:${it.shotId ?? ''}`);
    return !cur || cur.status === 'failed' || cur.status === 'rejected' || stage === 'editing';
  });
  if (stage === 'editing') {
    const cur = latest.get('final:');
    if (cur?.status === 'generating') throw new GateError('העריכה כבר רצה');
  }
  if (!items.length) throw new GateError('כל הפריטים בשלב כבר נוצרו');
  const est = estimate(items);
  checkBudget(ctx, project, est.credits);
  return tx(ctx.db, () => {
    const ids = items.map((it) => createItem(ctx, project, it, { actor }));
    ctx.db
      .prepare(
        `INSERT INTO stage_gates (project_id, stage, started_at) VALUES (?, ?, ?)
         ON CONFLICT(project_id, stage) DO UPDATE SET started_at = excluded.started_at, approved_at = NULL, approved_by = NULL`,
      )
      .run(projectId, stage, ts(ctx));
    emit(ctx, {
      projectId,
      type: 'stage.started',
      actor,
      message: `הופעל שלב "${STAGE_HE[stage]}": ${items.length} פריטים · עלות משוערת ~$${est.usd}`,
      payload: { stage, count: items.length, estimate: est },
    });
    return { stage, created: ids.length, estimate: est };
  });
}

/** יצירה מחדש של פריט אחד, עם הערה אופציונלית (למשל "הדמות צריכה לחייך"). */
/** freshPrompt: הפרומפט נבנה מחדש מהשוט כפי שהוא עכשיו (אחרי תיקון של השוט), לא מהגרסה הקודמת */
export function regenerateItem(ctx: Ctx, mediaId: string, feedback = '', actor = ctx.config.ownerName, opts: { freshPrompt?: boolean } = {}) {
  const m = getMedia(ctx.db, mediaId);
  if (!m) throw new NotFoundError('פריט');
  const project = mustProject(ctx, m.projectId);
  if (m.status === 'generating') throw new GateError('הפריט עדיין בתהליך יצירה');
  const stage = stageOfKind(m.kind);
  if (isExternal(project, m.kind)) {
    // Higgsfield: לא יוצרים כאן — מסמנים לתיקון עם ההערה, ו-Claude/אתה מעלים גרסה חדשה
    return tx(ctx.db, () => {
      ctx.db.prepare("UPDATE media SET status = 'rejected', note = ?, updated_at = ? WHERE id = ?").run(feedback || m.note, ts(ctx), m.id);
      if (stage) ctx.db.prepare('UPDATE stage_gates SET approved_at = NULL, approved_by = NULL WHERE project_id = ? AND stage = ?').run(m.projectId, stage);
      emit(ctx, {
        projectId: m.projectId,
        type: 'media.redo_requested',
        actor,
        message: `בקשה לגרסה חדשה ב-Higgsfield: ${KIND_HE[m.kind]}${feedback ? ` — ${feedback}` : ''}`,
        payload: { mediaId: m.id, kind: m.kind, shotId: m.shotId, feedback },
      });
      recordFeedback(ctx, m.projectId, KIND_AREA[m.kind], feedback);
      return getMedia(ctx.db, m.id)!;
    });
  }
  if (!stage) throw new GateError('אי אפשר ליצור מחדש את התוצר הזה כאן');
  requireKie(ctx, stage, project);
  const { latest } = latestMedia(ctx, m.projectId);
  if (latest.get(`${m.kind}:${m.shotId ?? ''}`)?.id !== m.id) throw new GateError('יש גרסה חדשה יותר לפריט הזה');
  const plan = planStage(ctx, project, stage).find((it) => it.kind === m.kind && it.shotId === m.shotId);
  const credits = plan?.credits ?? 0;
  checkBudget(ctx, project, credits);
  return tx(ctx.db, () => {
    ctx.db.prepare("UPDATE media SET status = 'rejected', updated_at = ? WHERE id = ? AND status != 'failed'").run(ts(ctx), m.id);
    // אישור השלב מתבטל — יש פריט חדש שצריך לבדוק
    ctx.db.prepare('UPDATE stage_gates SET approved_at = NULL, approved_by = NULL WHERE project_id = ? AND stage = ?').run(m.projectId, stage);
    const id = createItem(
      ctx,
      project,
      { kind: m.kind, shotId: m.shotId, credits },
      {
        prompt: (m.kind === 'frame' || m.kind === 'clip') && !opts.freshPrompt ? m.prompt : undefined,
        // בפרומפט חדש מהשוט התיקון כבר בפנים — לא משכתבים אותו שוב לפי ההערה
        params: feedback && !opts.freshPrompt ? { feedback } : {},
        note: feedback,
        actor,
      },
    );
    emit(ctx, {
      projectId: m.projectId,
      type: 'media.regenerate',
      actor,
      message: `יצירה מחדש: ${KIND_HE[m.kind]} v${m.version + 1}${feedback ? ` — ${feedback}` : ''}`,
      payload: { mediaId: id, previousId: m.id, kind: m.kind },
    });
    recordFeedback(ctx, m.projectId, KIND_AREA[m.kind], feedback);
    return getMedia(ctx.db, id)!;
  });
}

const KIND_AREA: Record<MediaKind, LessonArea> = { frame: 'image', clip: 'motion', voiceover: 'audio', music: 'audio', final: 'editing', vo_segment: 'audio', lipsync: 'motion' };
const STAGE_AREA: Record<ProductionStage, LessonArea> = { images: 'image', animation: 'motion', audio: 'audio', editing: 'editing', delivery: 'general' };

export const KIND_HE: Record<MediaKind, string> = {
  frame: 'תמונה',
  clip: 'קליפ',
  voiceover: 'קריינות',
  music: 'מוזיקה',
  final: 'סרטון סופי',
  vo_segment: 'קטע קריינות',
  lipsync: 'ליפסינק',
};

/** בדיקת איכות של Claude על פריט (עובר / נפסל / לא ודאי + הערה). לא מאשר ולא דוחה — אוהד מחליט. לא ודאי לעולם לא נחשב עובר */
export function setMediaQa(ctx: Ctx, mediaId: string, input: { verdict?: string; note?: string; rules?: unknown }) {
  const m = getMedia(ctx.db, mediaId);
  if (!m) throw new NotFoundError('פריט');
  const verdict = input.verdict === 'pass' ? 'pass' : input.verdict === 'unsure' ? 'unsure' : 'fail';
  const rules = Array.isArray(input.rules) ? input.rules.map((r) => String(r).slice(0, 80)).slice(0, 80) : undefined;
  const prev = (m.params as { qa?: { verdict?: string; note?: string; at?: string } }).qa;
  const history = prev ? [...(((m.params as { qaHistory?: unknown[] }).qaHistory ?? []) as unknown[]), prev].slice(-5) : undefined;
  const params = { ...m.params, qa: { verdict, note: String(input.note ?? '').slice(0, 400), at: ts(ctx), ...(rules ? { rules } : {}) }, ...(history ? { qaHistory: history } : {}) };
  ctx.db.prepare('UPDATE media SET params = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(params), ts(ctx), m.id);
  return getMedia(ctx.db, m.id)!;
}

/** כל הטייקים של שוט (להשוואה) — מהחדש לישן, רק כאלה שיש להם קובץ */
export function mediaVersions(ctx: Ctx, mediaId: string) {
  const m = getMedia(ctx.db, mediaId);
  if (!m) throw new NotFoundError('פריט');
  return listMedia(ctx.db, m.projectId)
    .filter((x) => x.kind === m.kind && (x.shotId ?? '') === (m.shotId ?? '') && x.assetId)
    .sort((a, b) => b.version - a.version);
}

/** בחירת טייק בהשוואה: הוא מאושר ומוצג, האחרים נדחים */
export function pickVersion(ctx: Ctx, mediaId: string) {
  const m = getMedia(ctx.db, mediaId);
  if (!m) throw new NotFoundError('פריט');
  if (!m.assetId) throw new GateError('לטייק הזה אין קובץ');
  const at = ts(ctx);
  return tx(ctx.db, () => {
    for (const x of mediaVersions(ctx, mediaId)) {
      if (x.id === m.id) {
        ctx.db.prepare("UPDATE media SET status = 'approved', params = ?, updated_at = ? WHERE id = ?").run(JSON.stringify({ ...x.params, pickedAt: at }), at, x.id);
      } else if (x.status === 'ready' || x.status === 'approved') {
        ctx.db.prepare("UPDATE media SET status = 'rejected', updated_at = ? WHERE id = ?").run(at, x.id);
      }
    }
    emit(ctx, { projectId: m.projectId, type: 'media.approved', actor: ctx.config.ownerName, message: `נבחר טייק v${m.version}${m.shotId ? ` לשוט ${getShot(ctx.db, m.shotId)?.number ?? '?'}` : ''}`, payload: { mediaId: m.id } });
    return getMedia(ctx.db, m.id)!;
  });
}

/** לייק על טייק: סימון של אוהד לטייקים שאהב. לא נוגע בסטטוס, בבחירה או באישור */
export function setLiked(ctx: Ctx, mediaId: string, liked: boolean) {
  const m = getMedia(ctx.db, mediaId);
  if (!m) throw new NotFoundError('פריט');
  ctx.db.prepare('UPDATE media SET liked = ? WHERE id = ?').run(liked ? 1 : 0, m.id);
  return getMedia(ctx.db, m.id)!;
}

const DELETED_KIND_HE: Partial<Record<MediaKind, string>> = { frame: 'תמונה', clip: 'הנפשה', lipsync: 'ליפסינק' };

/** סבבי עריכה בתור או ברינדור שה-EDL שלהם צריך את הטייק (אחרי המחיקה הסבב נכשל, או שהקובץ נעלם באמצע רינדור) */
function liveEditRoundsUsing(ctx: Ctx, projectId: string, mediaId: string): number[] {
  const src = `media:${mediaId}`;
  const rows = ctx.db
    .prepare("SELECT round, edl FROM edit_runs WHERE project_id = ? AND status IN ('queued', 'running') AND instr(edl, ?) > 0")
    .all(projectId, src) as Array<{ round: number; edl: string }>;
  return rows
    .filter((r) => {
      const v = edlSchema.safeParse(parse<unknown>(r.edl, null));
      // EDL פגום שמזכיר את הטייק: עדיף לסרב מאשר לנחש
      return !v.success || edlSources(v.data).some((x) => x.needed && x.src === src);
    })
    .map((r) => r.round);
}

/**
 * מחיקת טייק (כפתור המחיקה בסטורי בורד): השורה נמחקת לגמרי, כך שהטייק יוצא מהדף ומההיסטוריה.
 * רק טייק של שוט (תמונה, הנפשה, ליפסינק). סרטון, קריינות ומוזיקה לא נמחקים כאן: גרסאות חדר התיקונים
 * והערותיהן נשענות על הסרטונים, ומכסת הטייקים האוטומטיים של הקריינות נספרת מהשורות.
 * לא נמחק: טייק מאושר, טייק שעדיין נוצר, וטייק שסבב עריכה בתור או ברינדור צריך.
 * מה שנשאר אחרי המחיקה, ב-deleted_media:
 * - העלות (spentCredits / usageFor ממשיכים לספור אותה: הכסף כבר יצא),
 * - מספר הגרסה (הטייק הבא של השוט לא יקבל שוב את אותו מספר),
 * - הקובץ (assets) נשאר במקום — הוא עשוי לשמש גם שוט או רפרנס — אבל לא חוזר לספריית PHOTOEDIT.
 * hf_run_items.media_id מתאפס: יומן הקרדיטים של היגספילד נשאר, בלי הפניה לשורה שאיננה.
 */
export function deleteMedia(ctx: Ctx, mediaId: string, actor = ctx.config.ownerName) {
  const m = getMedia(ctx.db, mediaId);
  if (!m) throw new NotFoundError('טייק');
  if (!DELETED_KIND_HE[m.kind] || !m.shotId) throw new GateError('אפשר למחוק כאן רק טייק של שוט (תמונה, הנפשה או ליפסינק)');
  if (m.status === 'approved') throw new GateError('טייק מאושר — בטל אישור לפני מחיקה');
  if (m.status === 'generating') throw new GateError('הטייק עדיין נוצר — אפשר למחוק אותו רק אחרי שיסתיים');
  const shotNumber = getShot(ctx.db, m.shotId)?.number ?? null;
  return tx(ctx.db, () => {
    const rounds = liveEditRoundsUsing(ctx, m.projectId, m.id);
    if (rounds.length) throw new GateError(`הטייק משמש בעריכה שממתינה או מרונדרת עכשיו (סבב ${rounds.join(', ')}) — אפשר למחוק אותו אחרי שהעריכה תסתיים`);
    const est = (m.params as { estCredits?: unknown }).estCredits;
    const spent = m.status === 'failed' ? 0 : (m.costCredits ?? (typeof est === 'number' && Number.isFinite(est) ? est : 0));
    ctx.db
      .prepare(
        `INSERT OR REPLACE INTO deleted_media (id, project_id, shot_id, kind, version, status, provider, asset_id, spent_credits, cost_credits, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(m.id, m.projectId, m.shotId, m.kind, m.version, m.status, m.provider, m.assetId, spent, m.costCredits, ts(ctx));
    ctx.db.prepare('UPDATE hf_run_items SET media_id = NULL WHERE media_id = ?').run(m.id);
    ctx.db.prepare('DELETE FROM media WHERE id = ?').run(m.id);
    emit(ctx, {
      projectId: m.projectId,
      type: 'media.deleted',
      actor,
      message: `נמחק טייק v${m.version} (${DELETED_KIND_HE[m.kind]})${shotNumber !== null ? ` משוט ${shotNumber}` : ''}`,
      payload: { mediaId: m.id, kind: m.kind, shotId: m.shotId, version: m.version },
    });
    return { ok: true, id: m.id };
  });
}

/** אישור בבת אחת של כל הטייקים שעברו את בדיקת האיכות של Claude ומחכים לאישור (נפסלים נשארים לך) */
export function approveQaPassed(ctx: Ctx, projectId: string, stage: ProductionStage) {
  mustProject(ctx, projectId);
  const kinds = STAGE_KINDS[stage] ?? [];
  const { latest } = latestMedia(ctx, projectId);
  const pass = [...latest.values()].filter((m) => kinds.includes(m.kind) && m.status === 'ready' && (m.params as { qa?: { verdict?: string } }).qa?.verdict === 'pass');
  if (!pass.length) throw new GateError('אין טייקים שעברו QA ומחכים לאישור');
  const at = ts(ctx);
  tx(ctx.db, () => {
    for (const m of pass) ctx.db.prepare("UPDATE media SET status = 'approved', updated_at = ? WHERE id = ?").run(at, m.id);
    emit(ctx, { projectId, type: 'media.approved', actor: ctx.config.ownerName, message: `אושרו ${pass.length} טייקים שעברו QA`, payload: { count: pass.length } });
  });
  return { approved: pass.length };
}

export function setItemApproval(ctx: Ctx, mediaId: string, approved: boolean) {
  const m = getMedia(ctx.db, mediaId);
  if (!m) throw new NotFoundError('פריט');
  if (approved && m.status !== 'ready' && m.status !== 'approved') throw new GateError('אפשר לאשר רק פריט שנוצר בהצלחה');
  ctx.db.prepare('UPDATE media SET status = ?, updated_at = ? WHERE id = ?').run(approved ? 'approved' : 'ready', ts(ctx), m.id);
  return getMedia(ctx.db, m.id)!;
}

/** אישור שלב: כל הפריטים מוכנים → כולם מאושרים, ואם "המשך אוטומטי" — השלב הבא מופעל. */
export function approveStage(ctx: Ctx, projectId: string, stage: ProductionStage, note = '', actor = ctx.config.ownerName) {
  const project = mustProject(ctx, projectId);
  assertPrereq(ctx, project, stage);
  const { latest } = latestMedia(ctx, projectId);
  const kinds = stage === 'delivery' ? ['final'] : STAGE_KINDS[stage];
  const expected = stage === 'delivery' ? [{ kind: 'final' as MediaKind, shotId: null }] : planStage(ctx, project, stage);
  const items = expected.map((it) => latest.get(`${it.kind}:${it.shotId ?? ''}`));
  const missing = items.filter((m) => !m || m.status === 'failed' || m.status === 'rejected').length;
  const running = items.filter((m) => m?.status === 'generating').length;
  if (running) throw new GateError(`${running} פריטים עדיין בתהליך יצירה`);
  if (missing) throw new GateError(`${missing} פריטים חסרים או נכשלו — צור אותם מחדש לפני האישור`);
  // הטייס לא מאשר דבר שלא נבדק: כל תמונה / קליפ חייבים לעבור QA, או להיות מאושרים כבר ע"י אוהד
  if (ctx.auto && (stage === 'images' || stage === 'animation')) {
    const bad = items.filter((m) => m && m.status !== 'approved' && (m.params as { qa?: { verdict?: string } }).qa?.verdict !== 'pass').length;
    if (bad) throw new GateError(`${bad} פריטים לא עברו בדיקת איכות — הטייס לא מאשר אותם`);
  }
  const result = tx(ctx.db, () => {
    for (const m of items) if (m && kinds.includes(m.kind)) ctx.db.prepare("UPDATE media SET status = 'approved', updated_at = ? WHERE id = ?").run(ts(ctx), m.id);
    ctx.db
      .prepare(
        `INSERT INTO stage_gates (project_id, stage, approved_at, approved_by, note) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project_id, stage) DO UPDATE SET approved_at = excluded.approved_at, approved_by = excluded.approved_by, note = excluded.note`,
      )
      .run(projectId, stage, ts(ctx), actor, note);
    ctx.db
      .prepare('INSERT INTO approvals (id, project_id, subject_type, subject_id, kind, decision, by, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(uid(), projectId, 'stage', stage, stage === 'delivery' ? 'client' : 'internal', 'approved', actor, note, ts(ctx));
    emit(ctx, {
      projectId,
      type: 'stage.approved',
      actor,
      message: `שלב "${STAGE_HE[stage]}" אושר`,
      payload: { stage },
    });
    recordFeedback(ctx, projectId, STAGE_AREA[stage], note, 'approval');
    return { stage, approved: true };
  });
  return result;
}

/**
 * "אשר סטורי בורד קיים": התמונות שכבר על השוטים (previewAssetId) הופכות לתמונות המאושרות של הסטורי בורד, בלי לייצר מחדש.
 * אותו קובץ, שורת מדיה חדשה. שוט שכבר יש לו טייק של ההפקה נשאר איתו. חסרה תמונה באחד השוטים — לא נוגעים בכלום.
 */
export function adoptBoardImages(ctx: Ctx, projectId: string, actor = ctx.config.ownerName): number {
  mustProject(ctx, projectId);
  const sb = currentStoryboard(ctx.db, projectId);
  if (!sb) throw new GateError('אין סטורי בורד לאישור');
  const shots = listShots(ctx.db, sb.id);
  if (!shots.length) throw new GateError('אין שוטים בסטורי בורד');
  const { latest } = latestMedia(ctx, projectId);
  const old = new Set([...outdatedFrameShots(ctx, projectId), ...stalePreviewShots(ctx, projectId)]);
  const nums = (list: Shot[]) => list.map((s) => s.number).join(', ');
  const stale = shots.filter((s) => old.has(s.id));
  if (stale.length) throw new GateError(`שוטים ${nums(stale)} תוקנו ומחכים לתמונה חדשה — אי אפשר לאשר את התמונה הישנה`);
  const running = shots.filter((s) => latest.get(`frame:${s.id}`)?.status === 'generating');
  if (running.length) throw new GateError(`התמונה של שוטים ${nums(running)} עדיין נוצרת`);
  const assetOf = (s: Shot) => {
    const a = s.previewAssetId ? getAssetRow(ctx.db, s.previewAssetId) : null;
    return a && String(a.mime).startsWith('image/') && fs.existsSync(a.stored_path) ? a : null;
  };
  const adopt: Array<{ shot: Shot; asset: NonNullable<ReturnType<typeof assetOf>> }> = [];
  const missing: Shot[] = [];
  for (const s of shots) {
    const m = latest.get(`frame:${s.id}`);
    if (m && (m.status === 'ready' || m.status === 'approved')) continue;
    // טייק שנדחה = אוהד ביקש תמונה אחרת — לא חוזרים בשקט לתמונה הישנה
    const asset = m?.status === 'rejected' ? null : assetOf(s);
    if (asset) adopt.push({ shot: s, asset });
    else missing.push(s);
  }
  if (missing.length) throw new GateError(`לשוטים ${nums(missing)} אין תמונה — צריך תמונה לכל שוט לפני שעוברים להנפשה`);
  if (!adopt.length) return 0;
  return tx(ctx.db, () => {
    for (const { shot, asset } of adopt) {
      ctx.db
        .prepare(
          `INSERT INTO media (id, project_id, shot_id, kind, version, status, provider, model, prompt, params, asset_id, note, created_at, updated_at)
           VALUES (?, ?, ?, 'frame', ?, 'approved', 'manual', ?, ?, ?, ?, 'התמונה מהסטורי בורד', ?, ?)`,
        )
        .run(
          uid(),
          projectId,
          shot.id,
          nextVersion(ctx, projectId, 'frame', shot.id),
          shot.imageModel || 'סטורי בורד',
          shot.imagePrompt,
          json({ source: 'storyboard', shotSignature: frameSignature(shot) }),
          asset.id,
          ts(ctx),
          ts(ctx),
        );
    }
    emit(ctx, {
      projectId,
      type: 'media.approved',
      actor,
      message: `${adopt.length} תמונות מהסטורי בורד אושרו כתמונות של ההפקה, בלי יצירה מחדש`,
      payload: { count: adopt.length, source: 'storyboard' },
    });
    return adopt.length;
  });
}

/** "בוצע מחוץ למערכת": השלב נעשה ידנית (Higgsfield, עריכה בתוכנה אחרת) — מסמנים אותו כמאושר בלי פריטים */
export function markStageDoneExternally(ctx: Ctx, projectId: string, stage: ProductionStage, note = '', actor = ctx.config.ownerName) {
  mustProject(ctx, projectId);
  return tx(ctx.db, () => {
    ctx.db
      .prepare(
        `INSERT INTO stage_gates (project_id, stage, approved_at, approved_by, note) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project_id, stage) DO UPDATE SET approved_at = excluded.approved_at, approved_by = excluded.approved_by, note = excluded.note`,
      )
      .run(projectId, stage, ts(ctx), actor, note || 'בוצע מחוץ למערכת');
    emit(ctx, {
      projectId,
      type: 'stage.done_externally',
      actor,
      message: `שלב "${STAGE_HE[stage]}" סומן כבוצע מחוץ למערכת${note ? `: ${note}` : ''}`,
      payload: { stage },
    });
    return { stage, approved: true };
  });
}

export function reopenStage(ctx: Ctx, projectId: string, stage: ProductionStage) {
  mustProject(ctx, projectId);
  ctx.db.prepare('UPDATE stage_gates SET approved_at = NULL, approved_by = NULL WHERE project_id = ? AND stage = ?').run(projectId, stage);
  // שלבים מאוחרים יותר תלויים בשלב הזה — גם האישור שלהם מתבטל
  for (const later of PRODUCTION_STAGES.slice(PRODUCTION_STAGES.indexOf(stage) + 1)) {
    ctx.db.prepare('UPDATE stage_gates SET approved_at = NULL, approved_by = NULL WHERE project_id = ? AND stage = ?').run(projectId, later);
  }
  emit(ctx, { projectId, type: 'stage.reopened', actor: ctx.config.ownerName, message: `שלב "${STAGE_HE[stage]}" נפתח מחדש`, payload: { stage } });
  return { stage, reopened: true };
}

/** תמונת מצב לממשק: פריטים לכל שלב, אישורים, הערכת עלות לשלב הבא והוצאה עד כה. */
export function productionOverview(ctx: Ctx, projectId: string) {
  const project = mustProject(ctx, projectId);
  const gates = listGates(ctx.db, projectId);
  const { latest, all } = latestMedia(ctx, projectId);
  const shots = approvedShots(ctx, projectId);
  const stages = PRODUCTION_STAGES.map((stage) => {
    const plan = stage === 'delivery' ? [] : planStage(ctx, project, stage);
    const items = plan.map((it) => ({ ...it, media: latest.get(`${it.kind}:${it.shotId ?? ''}`) ?? null }));
    let canStart = false;
    let blockedReason: string | null = null;
    try {
      assertPrereq(ctx, project, stage);
      canStart = stage !== 'delivery';
    } catch (e) {
      blockedReason = (e as Error).message;
    }
    const toCreate = plan.filter((it) => {
      const cur = latest.get(`${it.kind}:${it.shotId ?? ''}`);
      return !cur || cur.status === 'failed' || cur.status === 'rejected';
    });
    return {
      stage,
      gate: gates[stage] ?? null,
      items,
      canStart,
      blockedReason,
      pendingEstimate: estimate(toCreate),
      fullEstimate: estimate(plan),
      hfCredits: Math.round(plan.reduce((a, it) => a + (it.hfCredits ?? 0), 0) * 100) / 100,
      hfRun: stage === 'images' || stage === 'animation' ? lastHfRun(ctx, projectId, stage) : null,
    };
  });
  const spent = spentCredits(ctx, projectId);
  return {
    stages,
    shots: shots,
    history: all.filter((m) => m.status === 'rejected' || m.status === 'failed').slice(0, 50),
    spentUsd: creditsToUsd(spent),
    budgetUsd: project.settings.budgetUsd,
    kieConfigured: ctx.providers.media.isConfigured(),
    generator: project.settings.generator,
    storyboardEditing: storyboardEditingAfterApproval(ctx, projectId),
    hfRoute: project.settings.hfRoute,
    aspect: aspectFor(project.brief.aspectRatio),
    autoAdvance: project.settings.autoAdvance,
  };
}

/** הסטטוס לשלב (עבור מנוע המצב) */
export function stageProgress(ctx: Ctx, projectId: string) {
  return productionOverview(ctx, projectId);
}

export const REALISM_VERDICTS = ['keep', 'upgrade', 'redo'] as const;
export type RealismVerdict = (typeof REALISM_VERDICTS)[number];
export interface MediaRealism {
  verdict: RealismVerdict;
  severity: number;
  issues: string[];
  proposal: string;
  at: string;
  /** מה הבעלים בחר (keep / upgrade / redo) — שוט שהוחלט עליו לא נשאל שוב */
  decision?: RealismVerdict;
  decidedAt?: string;
}
export const realismOf = (m: { params: Record<string, unknown> } | null | undefined): MediaRealism | null => {
  const r = (m?.params as { realism?: MediaRealism } | undefined)?.realism;
  return r && (REALISM_VERDICTS as readonly string[]).includes(r.verdict) ? r : null;
};

/**
 * בדיקת ריאליזם של סוכן על תמונה (מעבר ריאליזם): keep / upgrade / redo, חומרה 0–10, ליקויים והצעה.
 * לא מאשר ולא דוחה — הבעלים בוחר לכל שוט. decision נכתב רק מהתשובה של הבעלים (דרך הטייס).
 */
export function setMediaRealism(ctx: Ctx, mediaId: string, input: { verdict?: unknown; severity?: unknown; issues?: unknown; proposal?: unknown; decision?: unknown }) {
  const m = getMedia(ctx.db, mediaId);
  if (!m) throw new NotFoundError('פריט');
  if (m.kind !== 'frame') throw new GateError('בדיקת ריאליזם רק לתמונה', 400);
  const prev = realismOf(m);
  const isV = (v: unknown): v is RealismVerdict => typeof v === 'string' && (REALISM_VERDICTS as readonly string[]).includes(v);
  let realism: MediaRealism;
  if (input.decision !== undefined) {
    if (!prev) throw new GateError('אין בדיקת ריאליזם לפריט הזה', 400);
    if (!isV(input.decision)) throw new GateError('החלטה לא מוכרת', 400);
    realism = { ...prev, decision: input.decision, decidedAt: ts(ctx) };
  } else {
    // הבעלים כבר החליט על התמונה הזו: דיווח חוזר לא מוחק את ההחלטה (והשוט לא נשאל שוב)
    if (prev?.decision) throw new GateError('כבר הוחלט על התמונה הזו במעבר הריאליזם', 409, { code: 'decided', decision: prev.decision });
    if (!isV(input.verdict)) throw new GateError('verdict חייב להיות keep / upgrade / redo', 400);
    const sev = Math.max(0, Math.min(10, Math.round(Number(input.severity) || 0)));
    const issues = Array.isArray(input.issues) ? input.issues.map((x) => String(x).slice(0, 200)).filter(Boolean).slice(0, 20) : [];
    realism = { verdict: input.verdict, severity: sev, issues, proposal: String(input.proposal ?? '').slice(0, 600), at: ts(ctx) };
  }
  const params = { ...m.params, realism };
  ctx.db.prepare('UPDATE media SET params = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(params), ts(ctx), m.id);
  return realism;
}

/**
 * התמונה של שוט הוחלפה (מעבר ריאליזם): הקליפ וקליפ הליפסינק שנוצרו מהתמונה הישנה נפסלים ושלב ההנפשה נפתח מחדש,
 * כדי שההנפשה תיווצר מהתמונה החדשה (דרך שאלות התשלום הרגילות). מחזיר את סוגי התוצרים שנפסלו.
 */
export function invalidateShotMotion(ctx: Ctx, projectId: string, shotId: string, why: string, actor = ctx.config.ownerName): MediaKind[] {
  return tx(ctx.db, () => {
    const { latest } = latestMedia(ctx, projectId);
    const out: MediaKind[] = [];
    for (const kind of ['clip', 'lipsync'] as const) {
      const m = latest.get(`${kind}:${shotId}`);
      if (!m || (m.status !== 'ready' && m.status !== 'approved')) continue;
      // בלי הערה: ההערה הופכת להוראה למודל בטייק הבא, והסיבה כאן לא נוגעת לתנועה
      ctx.db.prepare("UPDATE media SET status = 'rejected', note = '', updated_at = ? WHERE id = ?").run(ts(ctx), m.id);
      out.push(kind);
    }
    if (out.includes('clip')) ctx.db.prepare("UPDATE stage_gates SET approved_at = NULL, approved_by = NULL WHERE project_id = ? AND stage = 'animation'").run(projectId);
    if (out.length)
      emit(ctx, {
        projectId,
        type: 'media.redo_requested',
        actor,
        message: `שוט ${getShot(ctx.db, shotId)?.number ?? '?'}: ${why}`,
        payload: { shotId, kinds: out, feedback: why },
      });
    return out;
  });
}

export function nextStage(stage: ProductionStage): ProductionStage | null {
  return PRODUCTION_STAGES[PRODUCTION_STAGES.indexOf(stage) + 1] ?? null;
}

/* ---------- תוצרים מבחוץ (Higgsfield / העלאה ידנית) ---------- */

export interface ExternalMediaInput {
  kind: MediaKind;
  shotId?: string | null;
  /** תוכן הקובץ; קובץ גדול (סרטון סופי) מגיע ב-filePath — כבר על הדיסק של השרת, בלי לעבור בזיכרון */
  data?: Buffer;
  filePath?: string;
  mime: string;
  filename: string;
  model?: string;
  prompt?: string;
  /** higgsfield-unlimited | higgsfield-credits | manual */
  source?: string;
  /** קרדיטי Higgsfield שנוצלו (לא קרדיטי KIE) */
  hfCredits?: number | null;
  sourceUrl?: string;
  note?: string;
  /** טייק נוסף (וריאציה): לא דוחה את הטייקים הקודמים — בוחרים ביניהם בהשוואה */
  variant?: boolean;
  /**
   * עם variant: טייק מאושר נשאר הטייק של השוט — החדש נכנס לצידו (כמו טייק של הטייס), ושער השלב לא נפתח מחדש.
   * להעלאת טייקים ישנים לארכיון ההנפשות של פרויקט שכבר אושר / נמסר, בלי להחליף את מה שאושר ובלי לחסום את העריכה.
   */
  keepApproved?: boolean;
  /** מזהה התוצר אצל הספק (או hash): העלאה חוזרת של אותו תוצר לא יוצרת כפילות */
  sourceKey?: string;
  /** שדות נוספים ל-params (למשל מזהה הרצת העריכה) */
  extra?: Record<string, unknown>;
}

const EXT_MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', mp4: 'video/mp4', mov: 'video/quicktime', mp3: 'audio/mpeg', wav: 'audio/wav' };

/**
 * מוסיף גרסה חדשה לפריט מתוצר שנוצר מחוץ למערכת. הגרסה הקודמת מסומנת "הוחלף", והשלב חוזר לבדיקה.
 * כשהטייס פעיל, מה שאושר לא מוחלף ע"י מכונה: תוצר אוטומטי לפריט מאושר שעדיין נכון נכנס כטייק נוסף לצידו
 * (בקשת תיקון מסמנת "נדחה" לפני שמייצרים מחדש, ושוט ששונה מאז מוחלף כרגיל).
 */
export function addExternalMedia(ctx: Ctx, projectId: string, input: ExternalMediaInput, actor = ctx.config.ownerName) {
  const project = mustProject(ctx, projectId);
  const kind = input.kind;
  const sourceKey = input.sourceKey?.trim().slice(0, 200) || null;
  if (sourceKey) {
    const dup = ctx.db.prepare('SELECT id FROM media WHERE project_id = ? AND kind = ? AND source_key = ?').get(projectId, kind, sourceKey) as { id: string } | undefined;
    if (dup) {
      if (input.filePath) fs.rmSync(input.filePath, { force: true });
      return getMedia(ctx.db, dup.id)!;
    }
  }
  if (!['frame', 'clip', 'voiceover', 'music', 'final', 'lipsync', 'vo_segment'].includes(kind)) throw new GateError('סוג תוצר לא מוכר', 400);
  const perShot = kind === 'frame' || kind === 'clip' || kind === 'lipsync' || kind === 'vo_segment';
  const shotId = perShot ? (input.shotId ?? null) : null;
  if (perShot && !shotId) throw new GateError('חסר שוט לתמונה/קליפ', 400);
  const targetShot = shotId ? approvedShots(ctx, projectId).find((s) => s.id === shotId) : undefined;
  if (shotId && !targetShot) {
    throw new GateError('השוט לא שייך לסטורי בורד המאושר של הפרויקט', 400);
  }
  const ext = (input.filename.split('.').pop() ?? '').toLowerCase();
  const mime = input.mime && input.mime !== 'application/octet-stream' ? input.mime : (EXT_MIME[ext] ?? input.mime);
  const okType = kind === 'frame' ? mime.startsWith('image/') : kind === 'clip' || kind === 'final' || kind === 'lipsync' ? mime.startsWith('video/') : mime.startsWith('audio/');
  if (!okType) throw new GateError(`סוג הקובץ (${mime}) לא מתאים ל${KIND_HE[kind]}`, 400);
  const stage = stageOfKind(kind);
  const dir = path.join(ctx.config.dataDir, 'uploads', projectId, 'media');
  fs.mkdirSync(dir, { recursive: true });
  const id = uid();
  const file = path.join(dir, `${kind}-${id}.${EXT_MIME[ext] ? ext : (Object.entries(EXT_MIME).find(([, m]) => m === mime)?.[0] ?? 'bin')}`);
  if (input.filePath) fs.renameSync(input.filePath, file);
  else fs.writeFileSync(file, input.data ?? Buffer.alloc(0));
  const size = fs.statSync(file).size;
  const source = input.source || 'manual';
  // באיזה מנוע נוצרה התמונה לפי החתימה בקובץ (C2PA) — כשהתווית שנשלחה לא חד-משמעית, זה מה שמכריע
  const detectedEngine = kind === 'frame' && size <= 40 * 1024 * 1024 ? detectEngineFromBytes(input.data ?? fs.readFileSync(file)) : null;
  return tx(ctx.db, () => {
    const { latest } = latestMedia(ctx, projectId);
    const prev = latest.get(`${kind}:${shotId ?? ''}`);
    const madeFor = (prev?.params as { shotSignature?: string | null } | undefined)?.shotSignature;
    // הפריט המאושר עדיין נכון: השוט לא שונה מאז ואין עליו בקשת תיקון
    const standing = prev?.status === 'approved' && (!targetShot || (targetShot.approval !== 'needs_revision' && (!madeFor || madeFor === frameSignature(targetShot))));
    const beside = !!input.variant || (standing && source !== 'manual' && kind !== 'final' && autopilotActive(ctx, projectId));
    // הטייק החדש נכנס לצד פריט מאושר: לא מוצג במקומו ולא פותח את השלב מחדש
    const besideApproved = beside && (!input.variant || (!!input.keepApproved && prev?.status === 'approved')) ? prev!.id : null;
    if (!beside && prev && prev.status !== 'failed' && prev.status !== 'rejected') {
      ctx.db.prepare("UPDATE media SET status = 'rejected', updated_at = ? WHERE id = ?").run(ts(ctx), prev.id);
    }
    const version = nextVersion(ctx, projectId, kind, shotId ?? null);
    const assetId = uid();
    ctx.db
      .prepare('INSERT INTO assets (id, project_id, filename, stored_path, mime, size, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(assetId, projectId, input.filename, file, mime, size, `media:${kind}`, ts(ctx));
    const provider = source.startsWith('higgsfield') ? 'higgsfield' : source === 'vo-segment' ? 'system' : 'manual';
    const label = input.model || (source === 'higgsfield-unlimited' ? 'Higgsfield · Unlimited' : source === 'higgsfield-credits' ? 'Higgsfield' : 'הועלה ידנית');
    ctx.db
      .prepare(
        `INSERT INTO media (id, project_id, shot_id, kind, version, status, provider, model, prompt, params, asset_id, note, source_key, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'ready', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        projectId,
        shotId,
        kind,
        version,
        provider,
        label,
        input.prompt ?? '',
        // החתימה של השוט ברגע ההעלאה: סגירת עריכה לא תפסול תוצר שכבר מתאים לתוכן החדש
        json({ ...(input.extra ?? {}), source, ...(detectedEngine ? { detectedEngine } : {}), hfCredits: input.hfCredits ?? null, sourceUrl: input.sourceUrl ?? null, shotSignature: targetShot ? frameSignature(targetShot) : null, ...(besideApproved ? { besideApproved } : {}) }),
        assetId,
        input.note ?? '',
        sourceKey,
        ts(ctx),
        ts(ctx),
      );
    if (!besideApproved && stage)
      ctx.db
        .prepare(
          `INSERT INTO stage_gates (project_id, stage, started_at) VALUES (?, ?, ?)
           ON CONFLICT(project_id, stage) DO UPDATE SET approved_at = NULL, approved_by = NULL, started_at = COALESCE(stage_gates.started_at, excluded.started_at)`,
        )
        .run(projectId, stage, ts(ctx));
    const shot = shotId ? getShot(ctx.db, shotId) : null;
    emit(ctx, {
      projectId,
      type: 'media.ready',
      actor,
      message: `${KIND_HE[kind]} חדשה${shot ? ` לשוט ${shot.number}` : ''} · ${label}${input.hfCredits ? ` · ${input.hfCredits} קרדיטים ב-Higgsfield` : source === 'higgsfield-unlimited' ? ' · ללא עלות' : ''}`,
      payload: { mediaId: id, kind, shotId, source, hfCredits: input.hfCredits ?? null },
    });
    void project;
    return getMedia(ctx.db, id)!;
  });
}

/** מה מחכה לייצור ב-Higgsfield: לכל שוט — הפרומפט, ההערה האחרונה, יחס תמונה, ולקליפ גם התמונה המאושרת. */
/** shotIds — רק השוטים האלה, גם אם כבר יש להם תוצר (תיקון / וריאציות) */
export function externalRequests(ctx: Ctx, projectId: string, opts: { shotIds?: string[] } = {}) {
  const project = mustProject(ctx, projectId);
  const { latest } = latestMedia(ctx, projectId);
  const all = approvedShots(ctx, projectId);
  // שוטי מושן נבנים בקוד, ושוט שלא נוצר במודל (צילום אמיתי, ידני, תנועה בעריכה) — לא נכנסים לתור של היגספילד / KIE. שוט שנבחר במפורש נכנס
  const inQueue = (s: Shot, kind: 'frame' | 'clip') => (opts.shotIds ? !isCodeMotionShot(s) : isGenerativeShot(s, kind));
  const aspect = aspectFor(project.brief.aspectRatio);
  const gates = listGates(ctx.db, projectId);
  const pending = (kind: 'frame' | 'clip') =>
    all
      .filter((s) => inQueue(s, kind))
      .map((s) => {
        const cur = latest.get(`${kind}:${s.id}`);
        if (opts.shotIds) {
          if (!opts.shotIds.includes(s.id) || cur?.status === 'generating') return null;
        } else if (cur && (cur.status === 'ready' || cur.status === 'approved' || cur.status === 'generating')) return null;
        const frame = latest.get(`frame:${s.id}`);
        return {
          shotId: s.id,
          shotNumber: s.number,
          durationSec: s.durationSec,
          prompt: kind === 'frame' ? shotPrompt(s) : s.animationPrompt || s.action,
          action: s.action,
          narration: s.narration,
          character: s.character,
          wardrobe: s.wardrobe,
          feedback: cur?.status === 'rejected' || opts.shotIds ? cur?.note ?? '' : '',
          previousVersion: cur?.version ?? 0,
          ...(kind === 'clip'
            ? { approvedFrame: frame?.status === 'approved' ? { mediaId: frame.id, fileUrl: `/api/media/${frame.id}/file` } : null }
            : {}),
        };
      })
      .filter(Boolean);
  return {
    // המסלול שאוהד בחר במערכת: unlimited = רק Unlimited בדפדפן; credits = CLI בקרדיטים (מסלול B)
    project: { id: project.id, name: project.name, generator: project.settings.generator, hfRoute: project.settings.hfRoute },
    aspect: aspect.image,
    characters: project.brief.characters,
    visualStyle: project.brief.visualStyle,
    images: pending('frame'),
    animation: gates.images?.approvedAt ? pending('clip') : [],
    // נבנים בקוד בלבד (HTML/Canvas → MP4); היגספילד ופינטרסט רק לרפרנס
    motion: all
      .filter((s) => isCodeMotionShot(s))
      .map((s) => ({ shotId: s.id, shotNumber: s.number, durationSec: s.durationSec, narration: s.narration, action: s.action, spec: s.animationPrompt, design: s.imagePrompt })),
    // לא נוצרים במודל: צריך להעלות קובץ (או שהעריכה בונה מהסטיל)
    manual: all
      .filter((s) => !isCodeMotionShot(s) && (!isGenerativeShot(s, 'frame') || !isGenerativeShot(s, 'clip')))
      .map((s) => ({ shotId: s.id, shotNumber: s.number, durationSec: s.durationSec, frame: !isGenerativeShot(s, 'frame'), clip: !isGenerativeShot(s, 'clip'), imageModel: s.imageModel, animationModel: s.animationModel })),
  };
}
