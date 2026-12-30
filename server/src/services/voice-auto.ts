/**
 * "בחר במקומי" בשלב הקריינות: לחיצה אחת בוחרת קול, מקליטה, בודקת כל טייק מול התסריט ומאשרת את הראשון שעבר.
 * טייק שלא עבר מוקלט שוב עם תיקוני הגייה, עד התקרה שהוצגה על הכפתור. לא עבר אף אחד — שום דבר לא מאושר לבד.
 * המצב נשמר על הטייקים עצמם (params.autoPick), ולכן הפעלה מחדש של השרת ממשיכה מאותה נקודה.
 */
import { isHebrew, type Media } from '@apos/shared';
import { GateError, NotFoundError, type Ctx } from '../context.js';
import { json, tx, uid } from '../db/db.js';
import { getMedia, getProject } from '../db/repo.js';
import { emit } from '../workflow/events.js';
import { pickVersion } from '../workflow/production.js';
import { generateVoiceover, narrationSource, readsText, voiceoverTakes } from '../workflow/voiceover.js';
import { autopilotActive } from './autopilot/active.js';
import { chooseForProject } from './voice-choice.js';
import { nextRespell, requestVoiceQa, voiceQaOf } from './voice-qa.js';

/** כמה טייקים לכל היותר בלחיצה אחת (מוצג על הכפתור לפני האישור) */
export const AUTO_TAKES = 3;
const BY = 'בחירה אוטומטית';

interface AutoTag {
  run: string;
  voice: string;
  why: string;
}

const tagOf = (m: Media | null | undefined): AutoTag | null => {
  const t = m?.params.autoPick as AutoTag | undefined;
  return t && typeof t === 'object' && typeof t.run === 'string' ? t : null;
};
const setTag = (ctx: Ctx, id: string, tag: AutoTag) =>
  ctx.db.prepare('UPDATE media SET params = json_patch(params, ?), updated_at = ? WHERE id = ?').run(json({ autoPick: tag }), ctx.now().toISOString(), id);
const runTakes = (ctx: Ctx, projectId: string, run: string) => voiceoverTakes(ctx, projectId).filter((m) => tagOf(m)?.run === run);

const say = (ctx: Ctx, projectId: string, message: string, mediaId?: string) =>
  emit(ctx, { projectId, type: 'voiceover.auto', actor: BY, message, payload: mediaId ? { mediaId } : {} });

function record(ctx: Ctx, projectId: string, voiceId: string, tag: AutoTag): Media {
  const project = getProject(ctx.db, projectId)!;
  // עברית נתמכת רק ב-v3
  const model = isHebrew(project.brief.language) ? 'eleven_v3' : project.settings.elevenModel || 'eleven_v3';
  return tx(ctx.db, () => {
    const m = generateVoiceover(ctx, projectId, { voiceId, model, respell: nextRespell(ctx, projectId) });
    setTag(ctx, m.id, tag);
    return getMedia(ctx.db, m.id)!;
  });
}

/** הלחיצה. טייק קיים לתסריט הנוכחי נבדק קודם, בלי לשלם על הקלטה חדשה */
export async function startAutoVoice(ctx: Ctx, projectId: string) {
  const project = getProject(ctx.db, projectId);
  if (!project) throw new NotFoundError('פרויקט');
  const voice = ctx.providers.voice;
  if (!voice?.isConfigured()) throw new GateError('ElevenLabs לא מחובר — הדבק מפתח ב"מפתחות" בסרגל העליון.');
  const chars = narrationSource(ctx, projectId)?.text?.length ?? 0;
  if (!chars) throw new GateError('אין עדיין קריינות בתסריט');
  const voices = await voice.voicesFor(chars);
  // קול שכבר נבחר לפרויקט לא מוחלף בשקט רק כי המכסה בחשבון שלו נגמרה
  const chosen = project.settings.elevenVoiceId;
  if (chosen && !voices.some((v) => v.id === chosen) && (await voice.voices()).some((v) => v.id === chosen)) {
    throw new GateError('הקול שנבחר לפרויקט קיים רק בחשבון ElevenLabs הראשון, ושם אין מספיק מכסה. בחר קול אחר מהרשימה או חדש את המכסה.');
  }

  // מכאן בלי המתנות: שתי לחיצות במקביל לא יפתחו שתי הקלטות
  const fresh = getProject(ctx.db, projectId);
  const text = narrationSource(ctx, projectId)?.text ?? '';
  if (!fresh || !text) throw new GateError('אין עדיין קריינות בתסריט');
  const takes = voiceoverTakes(ctx, projectId);
  const usable = takes.filter((m) => m.assetId && readsText(m, text));
  if (usable.some((m) => m.status === 'approved')) throw new GateError('כבר יש קריינות מאושרת לתסריט הזה');
  if (autoVoiceState(ctx, projectId)?.active) throw new GateError('הבחירה האוטומטית כבר רצה');

  const waiting = usable.find((m) => m.status === 'ready');
  if (waiting && voiceQaOf(ctx, waiting.id)?.verdict !== 'fail') {
    const id = String(waiting.params.voiceId ?? '');
    setTag(ctx, waiting.id, { run: uid(), voice: voices.find((v) => v.id === id)?.name ?? '', why: 'הטייק שכבר הוקלט' });
    say(ctx, projectId, `בודק את טייק ${waiting.version} שכבר הוקלט`, waiting.id);
    onVoiceRecorded(ctx, waiting.id);
    return autoVoiceState(ctx, projectId);
  }

  const choice = chooseForProject(ctx, fresh, voices);
  if (!choice) throw new GateError('לא נמצא בחשבון ElevenLabs קול שאפשר לבחור לבד. בחר קול מהרשימה.');
  const m = record(ctx, projectId, choice.id, { run: uid(), voice: choice.name, why: choice.why });
  say(ctx, projectId, `נבחר הקול ${choice.name}: ${choice.why}`, m.id);
  return autoVoiceState(ctx, projectId);
}

/** ההקלטה הגיעה: לבדיקה. טייק שכבר נבדק ממשיך ישר להחלטה */
export function onVoiceRecorded(ctx: Ctx, mediaId: string) {
  const m = getMedia(ctx.db, mediaId);
  if (!m || !tagOf(m) || m.status !== 'ready') return;
  if (!requestVoiceQa(ctx, mediaId).jobId) onVoiceChecked(ctx, mediaId);
}

/** הבדיקה נגמרה: עבר — מאושר. לא עבר — טייק נוסף עד התקרה. לא ודאי — מחכה לאוהד */
export function onVoiceChecked(ctx: Ctx, mediaId: string) {
  const m = getMedia(ctx.db, mediaId);
  const tag = tagOf(m);
  // אוהד החליט בינתיים בעצמו (אישר, הקליט אחר) — לא נוגעים
  if (!m || !tag || m.status !== 'ready') return;
  const text = narrationSource(ctx, m.projectId)?.text ?? '';
  if (!readsText(m, text)) return;
  const verdict = voiceQaOf(ctx, m.id)?.verdict;
  if (verdict === 'pass') {
    pickVersion(ctx, m.id);
    say(ctx, m.projectId, `טייק ${m.version} עבר את הבדיקה ואושר`, m.id);
    return;
  }
  // הטייס האוטומטי מקליט לבד: לא שני מנועים על אותה קריינות
  if (verdict !== 'fail' || autopilotActive(ctx, m.projectId)) return;
  const voiceId = String(m.params.voiceId ?? '');
  if (!voiceId || runTakes(ctx, m.projectId, tag.run).length >= AUTO_TAKES) return;
  try {
    record(ctx, m.projectId, voiceId, tag);
  } catch (e) {
    // תוצאת הבדיקה עצמה נשמרת גם כשאי אפשר להקליט שוב
    say(ctx, m.projectId, `לא הוקלט טייק נוסף: ${e instanceof Error ? e.message : String(e)}`, m.id);
  }
}

export interface AutoVoiceState {
  phase: 'recording' | 'checking' | 'done' | 'failed' | 'owner';
  active: boolean;
  voice: string;
  why: string;
  take: number;
  round: number;
  max: number;
  message: string;
}

/** איפה הבחירה האוטומטית עומדת. טייק חדש שהוקלט ביד סוגר אותה */
export function autoVoiceState(ctx: Ctx, projectId: string): AutoVoiceState | null {
  const last = voiceoverTakes(ctx, projectId)[0];
  const tag = tagOf(last);
  if (!last || !tag) return null;
  const run = runTakes(ctx, projectId, tag.run);
  const base = { voice: tag.voice, why: tag.why, take: last.version, round: run.length, max: AUTO_TAKES };
  if (last.status === 'generating') return { ...base, phase: 'recording', active: true, message: '' };
  if (last.status === 'approved') return { ...base, phase: 'done', active: false, message: '' };
  if (last.status === 'failed') return { ...base, phase: 'failed', active: false, message: last.error ?? '' };
  if (last.status !== 'ready') return null;
  const checking = ctx.db
    .prepare("SELECT 1 FROM jobs WHERE project_id = ? AND type = 'voice.qa' AND status IN ('queued','running') AND json_extract(payload, '$.mediaId') = ? LIMIT 1")
    .get(projectId, last.id);
  if (checking) return { ...base, phase: 'checking', active: true, message: '' };
  if (!readsText(last, narrationSource(ctx, projectId)?.text ?? '')) return { ...base, phase: 'owner', active: false, message: 'הקריינות בתסריט השתנתה מאז ההקלטה' };
  return { ...base, phase: 'owner', active: false, message: voiceQaOf(ctx, last.id)?.summary ?? 'הבדיקה לא הושלמה' };
}
