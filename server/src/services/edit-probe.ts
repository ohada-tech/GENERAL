/**
 * אורך אמיתי של הקבצים שנכנסים לעריכה (רק בשרת: ffprobe על הקובץ שבדיסק, בלי לקרוא אותו לזיכרון).
 * תוצרים שהועלו מבחוץ נשמרים בלי אורך; בלי אורך המתכנן לא יודע איפה הקליפ נגמר ועלול להקפיא פריים.
 * נמדד פעם אחת ונשמר ב-media.duration_sec. בקליפ קובע מסלול התמונה (מסלול קול ארוך ממנו לא מאריך את הקליפ).
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import type { Ctx } from '../context.js';

const run = promisify(execFile);
const MAX_PER_CALL = 40;

export async function probeSeconds(file: string, video: boolean): Promise<number | null> {
  try {
    const { stdout } = await run('ffprobe', ['-v', 'error', ...(video ? ['-select_streams', 'v:0'] : []), '-show_entries', 'stream=duration:format=duration', '-of', 'json', file], { timeout: 20_000, maxBuffer: 256 * 1024 });
    const j = JSON.parse(stdout) as { streams?: Array<{ duration?: string }>; format?: { duration?: string } };
    const pos = (v: unknown) => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? n : null;
    };
    const stream = pos(j.streams?.[0]?.duration);
    const format = pos(j.format?.duration);
    const sec = video && stream !== null ? Math.min(stream, format ?? stream) : (format ?? stream);
    return sec === null ? null : Math.floor(sec * 1000) / 1000;
  } catch {
    return null;
  }
}

export async function probeEditSources(ctx: Ctx, projectId: string): Promise<number> {
  const rows = ctx.db
    .prepare(
      `SELECT m.id AS id, m.kind AS kind, a.stored_path AS path FROM media m JOIN assets a ON a.id = m.asset_id
       WHERE m.project_id = ? AND m.duration_sec IS NULL AND m.kind IN ('clip', 'voiceover', 'music') AND m.status IN ('approved', 'ready')
       ORDER BY m.created_at DESC LIMIT ?`,
    )
    .all(projectId, MAX_PER_CALL) as Array<{ id: string; kind: string; path: string }>;
  let done = 0;
  for (const r of rows) {
    if (!r.path || !fs.existsSync(r.path)) continue;
    const sec = await probeSeconds(r.path, r.kind === 'clip');
    if (sec === null) continue;
    ctx.db.prepare('UPDATE media SET duration_sec = ? WHERE id = ? AND duration_sec IS NULL').run(sec, r.id);
    done++;
  }
  return done;
}

/** אורך של קובץ שהועלה עכשיו (הסרטון הסופי) */
export async function probeMedia(ctx: Ctx, mediaId: string): Promise<number | null> {
  const r = ctx.db.prepare('SELECT a.stored_path AS path FROM media m JOIN assets a ON a.id = m.asset_id WHERE m.id = ?').get(mediaId) as { path: string } | undefined;
  if (!r?.path || !fs.existsSync(r.path)) return null;
  const sec = await probeSeconds(r.path, true);
  if (sec !== null) ctx.db.prepare('UPDATE media SET duration_sec = ? WHERE id = ?').run(sec, mediaId);
  return sec;
}
