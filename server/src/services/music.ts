/**
 * מוזיקה: הכיוון (מדיניות ההפקה ← תשובות מקדימות ← האפיון), האורך, והבקשה לטייק ב-ElevenLabs.
 * בלי כיוון שנקבע לפרויקט הפרומפט נשאר כמו שהיה תמיד.
 */
import type { Media } from '@apos/shared';
import { GateError, NotFoundError, type Ctx } from '../context.js';
import { json, parse, tx, uid } from '../db/db.js';
import { getMedia, getProject, listMedia } from '../db/repo.js';
import { emit } from '../workflow/events.js';
import { latestMedia } from '../workflow/production.js';
import { enqueueJob } from '../workflow/queue.js';
import { activeRunPolicy } from './autopilot/active.js';
import { projectPolicy } from './preflight.js';
import { artifactOf } from './quality.js';

const ts = (ctx: Ctx) => ctx.now().toISOString();
/** כרטיס הסיום שאחרי הקריינות, ורווח לפייד בסוף */
const VOICE_LEAD = 0.4;
const END_CARD = 4;
const TAIL = 2;
const MAX_TRIES = 4;

const policyOf = (ctx: Ctx, projectId: string) => activeRunPolicy(ctx, projectId) ?? projectPolicy(ctx, projectId);

/** טקסט של הבעלים לתוך פרומפט: בלי קישורים ובלי שורות חדשות */
const clean = (s: unknown) =>
  String(s ?? '')
    .replace(/https?:\/\/\S+|www\.\S+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** קטע "בהקלטה" שהמשימה שלו בוטלה לא ייגמר לעולם */
const hasJob = (ctx: Ctx, m: Media) =>
  !!ctx.db.prepare("SELECT 1 FROM jobs WHERE project_id = ? AND type = 'music.generate' AND status IN ('queued','running') AND json_extract(payload, '$.mediaId') = ? LIMIT 1").get(m.projectId, m.id);

/** הכיוון המוזיקלי שנקבע לפרויקט; ריק = לא נקבע */
export function musicDirection(ctx: Ctx, projectId: string): string {
  const brief = clean(policyOf(ctx, projectId).musicBrief);
  if (brief) return brief.slice(0, 400);
  const row = ctx.db.prepare('SELECT answers FROM preflight WHERE project_id = ?').get(projectId) as { answers: string } | undefined;
  const answers = parse<Record<string, unknown> | null>(row?.answers, null);
  if (!answers || typeof answers !== 'object') return '';
  return Object.entries(answers)
    .filter(([k, v]) => /^music[._-]/.test(k) && typeof v === 'string')
    .map(([, v]) => clean(v))
    .filter((v) => v && !/^(auto|none|yes|no|true|false)$/i.test(v))
    .join('; ')
    .slice(0, 400);
}

export function musicPrompt(ctx: Ctx, projectId: string, feedback: string): string {
  const p = getProject(ctx.db, projectId)!;
  const b = p.brief;
  const direction = musicDirection(ctx, projectId);
  if (!direction) {
    return [
      `Instrumental background music for a ${b.durationSec ?? 30}-second ${b.videoType || 'commercial'} video`,
      b.tone && `tone: ${b.tone}`,
      b.visualStyle && `visual style: ${b.visualStyle}`,
      b.targetAudience && `audience: ${b.targetAudience}`,
      'modern, clean mix, no vocals, suitable under voice-over',
      feedback && `adjust: ${feedback}`,
    ]
      .filter(Boolean)
      .join('; ')
      .slice(0, 480);
  }
  return [
    `Instrumental background music for a ${Math.round(musicSeconds(ctx, projectId))}-second ${clean(b.videoType) || 'commercial'} film`,
    `creative direction (may be in Hebrew): ${direction}`,
    b.tone && `tone: ${clean(b.tone)}`,
    'Strictly instrumental: no vocals, no choir, no spoken words. Leave room in the mid range for a voice-over. Clean mix, one coherent piece with a natural musical ending',
    feedback && `adjust: ${clean(feedback)}`,
  ]
    .filter(Boolean)
    .join('; ')
    .slice(0, 900);
}

/** אורך הקטע: אורך הסרטון או הקריינות + כרטיס הסיום, עם רווח לפייד */
export function musicSeconds(ctx: Ctx, projectId: string): number {
  const planned = getProject(ctx.db, projectId)?.brief.durationSec ?? null;
  const voice = latestMedia(ctx, projectId).latest.get('voiceover:');
  const vo = voice && (voice.status === 'ready' || voice.status === 'approved') ? (voice.durationSec ?? 0) : 0;
  const sec = vo > 0 ? Math.max(planned ?? 0, vo + VOICE_LEAD + END_CARD) + TAIL : (planned ?? 30) + 3;
  return Math.max(10, Math.min(300, Math.ceil(sec)));
}

/**
 * טייק מוזיקה אחד דרך ElevenLabs (לעולם לא KIE). אותו כיוון = אותו טייק; טייק שנדחה או נכשל = ניסיון חדש עם ההערה.
 * לא דוחה ולא מחליף קטע קיים. null = אין צורך (כבוי בהפקה, או ששלב הסאונד כבר אושר).
 */
export function requestMusic(ctx: Ctx, projectId: string, actor = ctx.config.ownerName): Media | null {
  const project = getProject(ctx.db, projectId);
  if (!project) throw new NotFoundError('פרויקט');
  if (policyOf(ctx, projectId).music === 'none' || !project.settings.music) return null;
  return tx(ctx.db, () => {
    const all = listMedia(ctx.db, projectId).filter((m) => m.kind === 'music');
    const approved = all.find((m) => m.status === 'approved' && m.assetId);
    // קטע שאושר או הועלה ביד נשאר הקטע של הסרטון
    if (ctx.auto && approved) return approved;
    const manual = all.find((m) => m.provider === 'manual' && m.status === 'ready' && m.assetId);
    if (ctx.auto && manual) return manual;
    if (ctx.auto && ctx.db.prepare("SELECT 1 FROM stage_gates WHERE project_id = ? AND stage = 'audio' AND approved_at IS NOT NULL").get(projectId)) return null;
    const seconds = musicSeconds(ctx, projectId);
    const base = musicPrompt(ctx, projectId, '');
    // האורך לא חלק מהמפתח: שינוי קטן בקריינות לא קונה קטע חדש
    const hash = artifactOf(musicDirection(ctx, projectId), project.brief.tone, project.brief.videoType, project.brief.durationSec, musicDirection(ctx, projectId) ? '' : base);
    const mine = all.filter((m) => m.params.musicHash === hash);
    const live = mine.find((m) => (m.status === 'generating' && hasJob(ctx, m)) || ((m.status === 'ready' || m.status === 'approved') && m.assetId && (m.durationSec ?? seconds) >= seconds - TAIL - 0.5));
    if (live) return live;
    const voice = ctx.providers.voice;
    if (!voice?.isConfigured()) throw new GateError('ElevenLabs לא מחובר — הדבק מפתח ב"מפתחות" בסרגל העליון.');
    if (mine.length >= MAX_TRIES) throw new GateError(`כבר נוצרו ${mine.length} קטעי מוזיקה לכיוון הזה. כדאי להאזין ולבחור, או לשנות את הכיוון.`);
    const notes = mine
      .filter((m) => m.status === 'rejected')
      .map((m) => clean(m.note))
      .filter(Boolean);
    const prompt = notes.length ? musicPrompt(ctx, projectId, [...new Set(notes)].join('; ').slice(0, 200)) : base;
    const id = uid();
    const version = Math.max(0, ...all.map((m) => m.version)) + 1;
    ctx.db
      .prepare(
        `INSERT INTO media (id, project_id, shot_id, kind, version, status, provider, model, prompt, params, note, source_key, created_at, updated_at)
         VALUES (?, ?, NULL, 'music', ?, 'generating', 'elevenlabs', 'ElevenLabs · Music', ?, ?, '', ?, ?, ?)`,
      )
      .run(
        id,
        projectId,
        version,
        prompt,
        json({
          estCredits: 0,
          direct: 'elevenlabs',
          seconds,
          musicHash: hash,
          attempt: mine.length + 1,
          ...(ctx.auto ? { auto: true, autopilotRun: ctx.autoRun ?? null } : {}),
          requestedBy: actor,
          ...(approved ? { besideApproved: approved.id } : {}),
        }),
        `music:${hash}:${mine.length + 1}`,
        ts(ctx),
        ts(ctx),
      );
    if (!approved) ctx.db.prepare("UPDATE stage_gates SET approved_at = NULL, approved_by = NULL WHERE project_id = ? AND stage = 'audio'").run(projectId);
    enqueueJob(ctx, { projectId, type: 'music.generate', payload: { mediaId: id, shotId: null }, idempotencyKey: `music.generate:media:${id}`, actor });
    emit(ctx, { projectId, type: 'music.requested', actor, message: `מוזיקה ב-ElevenLabs: קטע ${version} (${seconds} שניות)`, payload: { mediaId: id, version } });
    return getMedia(ctx.db, id)!;
  });
}
