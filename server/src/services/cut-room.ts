/**
 * חדר עריכה (כמו החדר שנבנה לרול מרקט): אוהד קובע רק כמה זמן כל שוט מופיע בסרט.
 * אורך הסרט והקריינות קבועים: מה שמוסיפים לשוט אחד יורד מהשכן שלו. האורכים נשמרים בפריימים (30 לשנייה, כמו ההרכבה),
 * וההרכבה בשרת (edit.render) עובדת לפיהם מהרגע שנשלחו, גם בגרסאות הבאות.
 */
import type { Media } from '@apos/shared';
import { GateError, NotFoundError, type Ctx } from '../context.js';
import { json, parse, tx } from '../db/db.js';
import { getProject } from '../db/repo.js';
import { emit } from '../workflow/events.js';
import { latestMedia, regenerateItem, startStage } from '../workflow/production.js';

export const CUT_FPS = 30;
/** השוט הכי קצר שאפשר: חצי שנייה */
export const CUT_MIN = 15;

export type CutLengths = Record<string, number>;
export interface FilmShot {
  id: string;
  number: number;
  narration: string;
  action: string;
  plannedSec: number;
}

/** השוטים שנכנסים לסרט: הסטורי בורד המאושר האחרון, בלי שוטים מוסתרים. null = אין סטורי בורד מאושר */
export function filmShots(ctx: Ctx, projectId: string): FilmShot[] | null {
  const sb = ctx.db.prepare("SELECT id FROM storyboards WHERE project_id = ? AND status = 'approved' ORDER BY version DESC LIMIT 1").get(projectId) as { id: string } | undefined;
  if (!sb) return null;
  const rows = ctx.db.prepare('SELECT id, number, fields FROM shots WHERE storyboard_id = ? AND hidden = 0 ORDER BY number').all(sb.id) as Array<{ id: string; number: number; fields: string }>;
  return rows.map((r) => {
    const f = parse<{ narration?: string; action?: string; durationSec?: number }>(r.fields, {});
    return { id: r.id, number: r.number, narration: f.narration ?? '', action: f.action ?? '', plannedSec: Number(f.durationSec) || 0 };
  });
}

/** כמה פריימים יש בקליפ. null = האורך לא ידוע */
export const sourceFrames = (sec: number | null | undefined) => (sec && sec > 0 ? Math.max(1, Math.floor(sec * CUT_FPS + 1e-6)) : null);

/** האורך של שוט בסרט, בפריימים: מה שנקבע בחדר העריכה, ואם לא נקבע — אורך השוט בסטורי בורד. אף פעם לא יותר ממה שיש בקליפ */
export function shotFrames(plannedSec: number, clipSec: number | null | undefined, set?: number): number {
  const max = sourceFrames(clipSec);
  const want = set ?? Math.max(CUT_FPS, Math.round((plannedSec || clipSec || 5) * CUT_FPS));
  return max === null ? want : Math.min(want, max);
}

const row = (ctx: Ctx, projectId: string) => ctx.db.prepare('SELECT draft, sent, sent_at FROM edit_cuts WHERE project_id = ?').get(projectId) as { draft: string | null; sent: string | null; sent_at: string | null } | undefined;

/** האורכים שנשלחו לרינדור (null = לא נקבעו, והסרט לפי הסטורי בורד) */
export const sentCut = (ctx: Ctx, projectId: string): CutLengths | null => parse<CutLengths | null>(row(ctx, projectId)?.sent ?? null, null);

const usable = (m: Media | undefined) => !!m && m.status === 'approved' && !!m.assetId;

function state(ctx: Ctx, projectId: string) {
  const project = getProject(ctx.db, projectId);
  if (!project) throw new NotFoundError('פרויקט');
  const { latest } = latestMedia(ctx, projectId);
  const film = filmShots(ctx, projectId);
  const saved = row(ctx, projectId);
  const sent = parse<CutLengths | null>(saved?.sent ?? null, null) ?? {};
  const shots = (film ?? []).map((s) => {
    const clip = latest.get(`clip:${s.id}`);
    const frame = latest.get(`frame:${s.id}`);
    const frames = shotFrames(s.plannedSec, clip?.durationSec, sent[s.id]);
    return {
      id: s.id,
      number: s.number,
      narration: s.narration,
      action: s.action,
      clipId: usable(clip) ? clip!.id : null,
      clipAsset: clip?.assetId ?? null,
      frameId: frame?.assetId ? frame.id : null,
      frames,
      min: Math.min(CUT_MIN, frames),
      max: sourceFrames(clip?.durationSec),
    };
  });
  return { project, latest, film, saved, shots };
}

/** האורכים שנשלחו מהדף, אחרי בדיקה: כל השוטים, בטווח של כל קליפ, ואורך הסרט לא השתנה */
function checked(shots: ReturnType<typeof state>['shots'], input: unknown): CutLengths {
  const given = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : null;
  if (!given || !shots.length) throw new GateError('לא נשלחו אורכי שוטים', 400);
  const out: CutLengths = {};
  for (const s of shots) {
    const n = given[s.id];
    if (typeof n !== 'number' || !Number.isInteger(n)) throw new GateError('השוטים בסרט השתנו. רענן את הדף', 409);
    if (n < s.min) throw new GateError(`שוט ${s.number} קצר מדי`, 400);
    if (s.max !== null && n > s.max) throw new GateError(`בקליפ של שוט ${s.number} אין מספיק חומר לאורך הזה`, 400);
    out[s.id] = n;
  }
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  if (Object.keys(given).length !== shots.length || sum(Object.values(out)) !== sum(shots.map((s) => s.frames))) throw new GateError('הסרט השתנה מאז שהדף נפתח. רענן את הדף', 409);
  return out;
}

export function cutRoom(ctx: Ctx, projectId: string) {
  const { latest, film, saved, shots } = state(ctx, projectId);
  const voice = latest.get('voiceover:');
  const music = latest.get('music:');
  const final = latest.get('final:');
  const missing: string[] = [];
  if (!film) missing.push('אין סטורי בורד מאושר');
  for (const s of shots) if (!s.clipId) missing.push(`שוט ${s.number}: אין קליפ מאושר`);
  let draft = parse<CutLengths | null>(saved?.draft ?? null, null);
  if (draft)
    try {
      draft = checked(shots, draft);
    } catch {
      // הסרט השתנה מאז הטיוטה (קליפ הוחלף, שוט נוסף)
      draft = null;
    }
  const words = Array.isArray(voice?.params.words) ? (voice!.params.words as Array<{ text?: unknown; start?: unknown; end?: unknown }>) : [];
  return {
    fps: CUT_FPS,
    missing,
    shots,
    draft,
    sentAt: saved?.sent_at ?? null,
    voice: usable(voice)
      ? {
          id: voice!.id,
          durationSec: voice!.durationSec,
          words: words.filter((w) => typeof w.text === 'string' && typeof w.start === 'number' && typeof w.end === 'number').map((w) => ({ text: w.text, start: w.start, end: w.end })),
        }
      : null,
    music: usable(music) ? { id: music!.id } : null,
    // own = הורכב כאן. סרט שנערך במקום אחר: הגרסה מכאן תהיה בלי הכתוביות והאפקטים שלו
    final: final ? { id: final.id, version: final.version, status: final.status, error: final.error, own: final.provider === 'ffmpeg' } : null,
  };
}

const save = (ctx: Ctx, projectId: string, draft: CutLengths) =>
  ctx.db
    .prepare('INSERT INTO edit_cuts (project_id, draft, updated_at) VALUES (?, ?, ?) ON CONFLICT(project_id) DO UPDATE SET draft = excluded.draft, updated_at = excluded.updated_at')
    .run(projectId, json(draft), ctx.now().toISOString());

/** שמירה אוטומטית בזמן העבודה. לא נוגעת בסרט */
export function saveCutDraft(ctx: Ctx, projectId: string, lengths: unknown) {
  save(ctx, projectId, checked(state(ctx, projectId).shots, lengths));
  return { saved: true };
}

/** "שמור ושלח לרינדור": האורכים נקבעים, והשרת מרכיב גרסה חדשה של הסרט (בלי עלות) */
export function sendCut(ctx: Ctx, projectId: string, lengths: unknown) {
  const { shots, latest } = state(ctx, projectId);
  const next = checked(shots, lengths);
  const lacking = shots.find((s) => !s.clipId);
  if (lacking) throw new GateError(`חסר קליפ מאושר לשוט ${lacking.number}`);
  const changed = shots.filter((s) => s.frames !== next[s.id]);
  if (!changed.length && latest.get('final:')?.status !== 'failed') throw new GateError('לא השתנה אורך של אף שוט');
  const final = latest.get('final:');
  if (final?.status === 'generating') throw new GateError('גרסה חדשה כבר ברינדור. אפשר לשלוח שוב כשהיא מוכנה');
  return tx(ctx.db, () => {
    save(ctx, projectId, next);
    ctx.db.prepare('UPDATE edit_cuts SET sent = draft, sent_at = updated_at WHERE project_id = ?').run(projectId);
    emit(ctx, { projectId, type: 'edit.cut_sent', actor: ctx.config.ownerName, message: `חדר עריכה: אורך של ${changed.length} שוטים השתנה, גרסה חדשה ברינדור`, payload: { shots: changed.map((s) => ({ number: s.number, from: s.frames, to: next[s.id] })) } });
    if (final) regenerateItem(ctx, final.id);
    else startStage(ctx, projectId, 'editing');
    return { sent: true, changed: changed.length };
  });
}
