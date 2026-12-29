/**
 * שלב הקריינות: קריינות מהתסריט דרך ElevenLabs (החשבון של אוהד), מיד אחרי התסריט —
 * בלי לחכות לתמונות ולהנפשה. הטקסט הוא הקריינות של התסריט כמו ש-ChatGPT כתב, או הנוסח שאוהד ערך על השוטים בסטורי בורד.
 * כל לחיצה = טייק חדש (גרסה), אפשר להשוות ולבחור. הטייק המאושר הוא זה שנכנס לעריכה.
 */
import { countWords, wordsPerSecond, type Media, type ScriptVersion } from '@apos/shared';
import { GateError, NotFoundError, type Ctx } from '../context.js';
import { json, tx, uid } from '../db/db.js';
import { getMedia, getProject, listMedia, listScripts } from '../db/repo.js';
import { activeRunPolicy } from '../services/autopilot/active.js';
import { recordFeedback } from '../services/learning.js';
import { projectPolicy } from '../services/preflight.js';
import { cleanRespell, speechText, type Respell } from '../services/speech-text.js';
import { emit } from './events.js';
import { productionNarration, productionScript } from './production.js';
import { enqueueJob } from './queue.js';

export { requestMusic } from '../services/music.js';

const ts = (ctx: Ctx) => ctx.now().toISOString();

export type NarrationSource = 'client' | 'internal' | 'draft';

const NONE = new Set(['', '—', '-', '–']);
/** הקריינות של התסריט כמו שהיא, שורה לכל סצנה */
export const narrationOf = (s: ScriptVersion): string =>
  s.content.scenes
    .map((x) => x.narration.trim())
    .filter((x) => !NONE.has(x))
    .join('\n');

/** הקריינות שתוקרא: מהתסריט שההפקה עובדת לפיו; אם אין — מהגרסה המאושרת פנימית; אם אין — מהגרסה האחרונה. הטייס: רק מהתסריט של ההפקה */
export function narrationSource(ctx: Ctx, projectId: string) {
  const all = listScripts(ctx.db, projectId);
  const production = productionScript(ctx, projectId);
  const pick = production ?? (ctx.auto ? null : (all.find((s) => s.status === 'internal_approved') ?? all[0] ?? null));
  if (!pick) return null;
  const source: NarrationSource = pick.status === 'client_approved' ? 'client' : pick.status === 'internal_approved' ? 'internal' : 'draft';
  return { scriptId: pick.id, version: pick.version, label: `v${pick.label || pick.version}`, source, text: (production && productionNarration(ctx, projectId)) ?? narrationOf(pick) };
}

export function voiceoverTakes(ctx: Ctx, projectId: string): Media[] {
  return listMedia(ctx.db, projectId)
    .filter((m) => m.kind === 'voiceover')
    .sort((a, b) => b.version - a.version);
}

export function voiceoverOverview(ctx: Ctx, projectId: string) {
  const project = getProject(ctx.db, projectId);
  if (!project) throw new NotFoundError('פרויקט');
  const n = narrationSource(ctx, projectId);
  const words = n ? countWords(n.text) : 0;
  return {
    connected: !!ctx.providers.voice?.isConfigured(),
    voiceId: project.settings.elevenVoiceId,
    model: project.settings.elevenModel || 'eleven_v3',
    voiceoverNeeded: project.brief.voiceoverNeeded,
    narration: n ? { ...n, chars: n.text.length, words, estSec: Math.round((words / wordsPerSecond(project.brief.language)) * 10) / 10 } : null,
    takes: voiceoverTakes(ctx, projectId),
  };
}

/** טקסט ארוך מזה הוא תקלה ולא קריינות של סרטון — הטייס לא משלם עליו לבד */
const AUTO_MAX_CHARS = 5000;

/** טייק "בהקלטה" שאין לו משימה (בוטלה, נמחקה) לא ייגמר לעולם ולא חוסם טייק חדש */
function releaseOrphans(ctx: Ctx, takes: Media[]): Media[] {
  return takes.map((m) => {
    if (m.status !== 'generating') return m;
    const job = ctx.db
      .prepare("SELECT 1 FROM jobs WHERE project_id = ? AND type = 'voiceover.generate' AND status IN ('queued','running') AND json_extract(payload, '$.mediaId') = ? LIMIT 1")
      .get(m.projectId, m.id);
    if (job) return m;
    ctx.db.prepare("UPDATE media SET status = 'failed', error = ?, updated_at = ? WHERE id = ? AND status = 'generating'").run('המשימה בוטלה לפני שהקריינות הגיעה', ts(ctx), m.id);
    return getMedia(ctx.db, m.id)!;
  });
}

/** הטייק מקריא את הטקסט הזה (קובץ שהועלה ביד שייך לתסריט שהוא מלווה) */
export const readsText = (m: Media, text: string): boolean => m.provider === 'manual' || m.prompt.replace(/\s+/g, ' ').trim() === text.replace(/\s+/g, ' ').trim();

export interface VoiceoverInput {
  voiceId?: string;
  model?: string;
  note?: string;
  /** כתיב אחר ל-TTS בטייק הזה בלבד. התסריט והכתוביות לא משתנים */
  respell?: Respell[];
}

/**
 * טייק קריינות חדש ב-ElevenLabs. עולה תווים מהמכסה של ElevenLabs — בלחיצה של אוהד, או בהרצה שהוא הפעיל.
 * הטייס: כמה טייקים חיים זה לצד זה, לא נדחה טייק קודם, לא מוחלף טייק מאושר ולא משתנה הקול של הפרויקט.
 */
export function generateVoiceover(ctx: Ctx, projectId: string, input: VoiceoverInput = {}, actor = ctx.config.ownerName) {
  const project = getProject(ctx.db, projectId);
  if (!project) throw new NotFoundError('פרויקט');
  if (!ctx.providers.voice?.isConfigured()) throw new GateError('ElevenLabs לא מחובר — הדבק מפתח ב"מפתחות" בסרגל העליון.');
  const auto = !!ctx.auto;
  const policy = auto ? (activeRunPolicy(ctx, projectId) ?? projectPolicy(ctx, projectId)) : null;
  const voiceId = (input.voiceId ?? (policy?.voiceId || project.settings.elevenVoiceId)).trim();
  const model = (input.model ?? (policy?.voiceModel || project.settings.elevenModel)).trim() || 'eleven_v3';
  if (!voiceId) throw new GateError('בחר קול ElevenLabs');
  const n = narrationSource(ctx, projectId);
  if (!n) throw new GateError(auto ? 'אין עדיין תסריט מאושר לקריינות' : 'אין עדיין תסריט — הקריינות נלקחת מהתסריט');
  if (!n.text) throw new GateError('אין קריינות בתסריט');
  const respell = cleanRespell(input.respell);
  const spokenText = speechText(ctx, projectId, n.text, respell);
  const note = (input.note ?? '').trim();
  return tx(ctx.db, () => {
    const takes = releaseOrphans(ctx, voiceoverTakes(ctx, projectId));
    const running = takes.filter((m) => m.status === 'generating').length;
    if (running && (!auto || running >= Math.max(1, policy!.voTakes))) throw new GateError('קריינות כבר נוצרת — חכה שתסתיים');
    if (auto) {
      if (spokenText.length > AUTO_MAX_CHARS) throw new GateError(`הקריינות ארוכה מדי להקלטה אוטומטית (${spokenText.length} תווים)`);
      const made = takes.filter((m) => m.params.auto && m.params.scriptId === n.scriptId).length;
      if (made >= Math.max(12, policy!.voTakes * 4)) throw new GateError(`כבר הוקלטו ${made} טייקים לתסריט הזה. כדאי להאזין ולבחור לפני שממשיכים.`);
    } else {
      // הקול והמודל נשמרים לפרויקט — שלב הסאונד והטייק הבא משתמשים באותו קול
      const settings = { ...project.settings, elevenVoiceId: voiceId, elevenModel: model };
      ctx.db.prepare('UPDATE projects SET settings = ? WHERE id = ?').run(json(settings), projectId);
      // הטייק הקודם מפנה מקום לחדש (נשאר ברשימה — אפשר לבחור בו שוב)
      ctx.db
        .prepare("UPDATE media SET status = 'rejected', updated_at = ? WHERE project_id = ? AND kind = 'voiceover' AND status IN ('ready', 'approved')")
        .run(ts(ctx), projectId);
    }
    // טייק מאושר שמקריא את התסריט הנוכחי נשאר במקומו, והחדש נכנס לצדו
    const standing = auto ? takes.find((m) => m.status === 'approved' && m.assetId && readsText(m, n.text)) : undefined;
    const id = uid();
    const version = (takes[0]?.version ?? 0) + 1;
    ctx.db
      .prepare(
        `INSERT INTO media (id, project_id, shot_id, kind, version, status, provider, model, prompt, params, note, created_at, updated_at)
         VALUES (?, ?, NULL, 'voiceover', ?, 'generating', 'elevenlabs', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        projectId,
        version,
        `ElevenLabs · ${model}`,
        n.text,
        json({
          estCredits: 0,
          direct: 'elevenlabs',
          voiceId,
          ttsModel: model,
          scriptId: n.scriptId,
          scriptVersion: n.version,
          scriptSource: n.source,
          spokenText,
          respell,
          ...(auto ? { auto: true, autopilotRun: ctx.autoRun ?? null, requestedBy: actor } : {}),
          ...(standing ? { besideApproved: standing.id } : {}),
        }),
        note,
        ts(ctx),
        ts(ctx),
      );
    // יש טייק חדש לבדוק — אישור שלב הסאונד מתבטל
    if (!standing) ctx.db.prepare("UPDATE stage_gates SET approved_at = NULL, approved_by = NULL WHERE project_id = ? AND stage = 'audio'").run(projectId);
    enqueueJob(ctx, { projectId, type: 'voiceover.generate', payload: { mediaId: id, shotId: null }, idempotencyKey: `voiceover.generate:media:${id}`, actor });
    emit(ctx, {
      projectId,
      type: 'voiceover.requested',
      actor,
      message: `קריינות ב-ElevenLabs: טייק ${version} (${spokenText.length} תווים, תסריט ${n.label})${respell.length ? `, כתיב אחר ל-${respell.length} מילים` : ''}${note ? ` — ${note}` : ''}`,
      payload: { mediaId: id, version, voiceId, model },
    });
    if (note) recordFeedback(ctx, projectId, 'audio', note);
    return getMedia(ctx.db, id)!;
  });
}
