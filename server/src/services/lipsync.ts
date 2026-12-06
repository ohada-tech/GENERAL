/**
 * ליפסינק: קטע הקריינות של כל שוט ליפסינק נחתך מהטייק שבסרטון (רק בשקט מתחת ל-65- dB) ונשמר כתוצר vo_segment לשוט.
 * את הקליפ עצמו מייצר Intone בהיגספילד, דרך ההרצה בקרדיטים (hf-runs, שלב lipsync) — כאן רק החיתוך.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { LIPSYNC_SILENCE_DB, LIPSYNC_SILENCE_MIN_SEC, parseSilences, segmentBounds, shotSpeechSpans, speechNeighbors, type TimedWord } from '@apos/shared';
import type { Ctx } from '../context.js';
import { GateError } from '../context.js';
import { currentStoryboard, getAssetRow, getMedia, listShots } from '../db/repo.js';
import type { JobHandler } from '../jobs/handlers.js';
import { addExternalMedia, latestMedia } from '../workflow/production.js';
import { ffprobeDuration } from './render.js';

const run = promisify(execFile);

/** המילים המתוזמנות של טייק קריינות (בשעון של הקובץ) */
export function voWords(params: Record<string, unknown>): TimedWord[] {
  const raw = params.words;
  if (!Array.isArray(raw)) return [];
  return (raw as Array<Record<string, unknown>>)
    .filter((w) => w && typeof w.text === 'string' && typeof w.start === 'number' && typeof w.end === 'number' && w.end >= w.start && w.start >= 0)
    .map((w) => ({ text: w.text as string, start: w.start as number, end: w.end as number }));
}

/** קטע הקריינות העדכני של שוט, אם נחתך מהטייק הזה */
export function currentSegment(ctx: Ctx, projectId: string, shotId: string, voMediaId: string) {
  const m = latestMedia(ctx, projectId).latest.get(`vo_segment:${shotId}`);
  return m && m.status !== 'failed' && m.status !== 'rejected' && (m.params as { voTake?: string }).voTake === voMediaId ? m : null;
}

async function silences(file: string, durationSec: number | null) {
  // silencedetect כותב ל-stderr; הפלט הוא null (לא נשמר קובץ)
  const r = await run('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-af', `silencedetect=noise=${LIPSYNC_SILENCE_DB}dB:d=${LIPSYNC_SILENCE_MIN_SEC}`, '-f', 'null', '-'], { maxBuffer: 32 * 1024 * 1024 }).catch(
    (e: { stderr?: string }) => {
      throw new GateError(`בדיקת השקט בקריינות נכשלה: ${String(e.stderr ?? e).slice(-200)}`);
    },
  );
  return parseSilences(r.stderr, durationSec);
}

/** חיתוך קטעי הקריינות לשוטי ליפסינק. שוט שאין לו שקט נקי בקצה — נרשם כתקלה, לא נחתך בתוך מילה */
export const voSegmentHandler: JobHandler<{ made: string[]; failed: Array<{ shotId: string; why: string }> }> = {
  async run(ctx, job) {
    const voId = String(job.payload.voMediaId ?? '');
    const want = Array.isArray(job.payload.shotIds) ? (job.payload.shotIds as unknown[]).map(String) : [];
    const vo = getMedia(ctx.db, voId);
    if (!vo || vo.projectId !== job.projectId || vo.kind !== 'voiceover' || !vo.assetId) throw new GateError('טייק הקריינות לא נמצא');
    const file = getAssetRow(ctx.db, vo.assetId)?.stored_path as string | undefined;
    if (!file || !fs.existsSync(file)) throw new GateError('קובץ הקריינות חסר בשרת');
    const words = voWords(vo.params);
    if (!words.length) throw new GateError('לטייק הקריינות אין תזמון מילים: אי אפשר לחתוך קטע לשוט');
    const sb = currentStoryboard(ctx.db, job.projectId);
    const shots = sb ? listShots(ctx.db, sb.id) : [];
    const spans = shotSpeechSpans(
      shots.map((s) => s.narration),
      words,
    );
    const duration = (await ffprobeDuration(file)) ?? vo.durationSec ?? null;
    const quiet = await silences(file, duration);
    const made: string[] = [];
    const failed: Array<{ shotId: string; why: string }> = [];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apos-vo-'));
    try {
      for (const shotId of want) {
        const k = shots.findIndex((s) => s.id === shotId);
        const span = k >= 0 ? spans[k] : null;
        if (!span) {
          failed.push({ shotId, why: 'השורה של השוט לא נמצאה בקריינות' });
          continue;
        }
        // השקט נבחר רק בין המילים של השוט לבין המילים השכנות: בקטע אין מילים של שורה אחרת
        const cut = segmentBounds(span, quiet, duration, undefined, speechNeighbors(span, words));
        if ('error' in cut) {
          failed.push({ shotId, why: cut.error === 'empty' ? 'השורה ריקה' : 'אין שקט נקי (מתחת ל-65- dB) בקצה הקטע, לא חותכים בתוך מילה' });
          continue;
        }
        const out = path.join(dir, `seg-${shotId}.wav`);
        await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(cut.from), '-to', String(cut.to), '-i', file, '-c:a', 'pcm_s16le', out]);
        const m = addExternalMedia(
          ctx,
          job.projectId,
          {
            kind: 'vo_segment',
            shotId,
            filePath: out,
            mime: 'audio/wav',
            filename: `vo-shot-${shots[k]!.number}.wav`,
            source: 'vo-segment',
            model: 'קטע קריינות',
            note: `${cut.from}–${cut.to} שנ׳ מטייק ${vo.version}`,
            extra: { voTake: vo.id, from: cut.from, to: cut.to, speech: [Math.max(0, span[0] - cut.from), span[1] - cut.from] },
          },
          'הטייס',
        );
        made.push(m.id);
        // קליפ ליפסינק שנוצר מקטע קודם (טייק קריינות אחר) כבר לא מתאים לקול שבסרט: נפסל ונוצר מחדש מהקטע החדש
        const lip = latestMedia(ctx, job.projectId).latest.get(`lipsync:${shotId}`);
        if (lip && (lip.status === 'ready' || lip.status === 'approved'))
          ctx.db
            .prepare("UPDATE media SET status = 'rejected', note = ?, updated_at = ? WHERE id = ?")
            .run('קטע הקריינות התחלף: ליפסינק מחדש מהקטע החדש', ctx.now().toISOString(), lip.id);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    if (!made.length && failed.length) throw new GateError(`לא נחתך אף קטע: ${failed.map((f) => f.why).join(' · ').slice(0, 300)}`);
    return { made, failed };
  },
  persist: (_ctx, _job, r) => r,
};
