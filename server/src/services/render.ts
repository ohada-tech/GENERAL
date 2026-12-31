/**
 * עריכה אוטומטית ב-ffmpeg: חיבור הקליפים לפי סדר השוטים, חיתוך לאורך השוט,
 * התאמה ליחס התמונה הסופי, קריינות + מוזיקת רקע מונמכת, ו-fade בסוף.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { ProviderError } from '../providers/types.js';
import { oneFfmpeg } from './ffmpeg-queue.js';

const run = promisify(execFile);

export async function ffprobeDuration(file: string): Promise<number | null> {
  try {
    const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]);
    const n = Number(stdout.trim());
    return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
  } catch {
    return null;
  }
}

export async function ffmpegAvailable() {
  try {
    await run('ffmpeg', ['-version']);
    return true;
  } catch {
    return false;
  }
}

export interface RenderInput {
  /** frames: אורך מדויק בפריימים (30 לשנייה), כשהאורכים נקבעו בחדר העריכה */
  clips: Array<{ path: string; durationSec: number; frames?: number }>;
  voice?: string | null;
  music?: string | null;
  width: number;
  height: number;
  output: string;
}

/** קידוד קל: ליבה אחת ותור קצר. ההרכבה רצה בתוך השרת (512MB לכל המערכת) */
const X264 = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-threads', '1', '-x264-params', 'rc-lookahead=0:sync-lookahead=0:ref=1:bframes=1:mbtree=0'];

/**
 * שני שלבים, כדי שהזיכרון לא יגדל עם מספר השוטים: כל קליפ מקודד לבד, אחד אחרי השני, ואז חיבור בלי קידוד חוזר והוספת הסאונד.
 * קודם כל הקליפים נפתחו יחד ב-ffmpeg אחד, וסרטון של 16 שוטים הפיל את השרת.
 */
export function buildRenderPlan(input: RenderInput, voiceSec: number | null, workDir: string) {
  const { clips, width: W, height: H } = input;
  const videoSec = clips.reduce((a, c) => a + c.durationSec, 0);
  // הקריינות לא נחתכת: אם היא ארוכה מהווידאו, הפריים האחרון מוחזק עד סופה
  const total = Math.max(videoSec, voiceSec ? voiceSec + 0.4 : 0);
  const pad = Math.max(0, total - videoSec);
  const parts = clips.map((c, i) => {
    const file = path.join(workDir, `part-${String(i).padStart(3, '0')}.mp4`);
    const hold = i === clips.length - 1 && pad > 0 ? `,tpad=stop_mode=clone:stop_duration=${pad.toFixed(2)}` : '';
    const fit = `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H}`;
    const vf = c.frames
      ? `fps=30,tpad=stop_mode=clone:stop=6,trim=end_frame=${c.frames},setpts=PTS-STARTPTS,${fit},format=yuv420p,setsar=1${hold}`
      : `trim=0:${c.durationSec.toFixed(2)},setpts=PTS-STARTPTS,${fit},fps=30,format=yuv420p,setsar=1${hold}`;
    return { file, args: ['-y', '-v', 'error', '-threads', '1', '-filter_threads', '1', '-i', c.path, '-map', '0:v:0', '-an', '-vf', vf, ...X264, '-video_track_timescale', '15360', file] };
  });

  const list = path.join(workDir, 'parts.txt');
  const join = ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', list];
  let idx = 1;
  const voiceIdx = input.voice ? idx++ : -1;
  const musicIdx = input.music ? idx++ : -1;
  if (input.voice) join.push('-i', input.voice);
  if (input.music) join.push('-i', input.music);
  const f: string[] = [];
  const fadeStart = Math.max(0, total - 1.5).toFixed(2);
  const audio: string[] = [];
  if (voiceIdx >= 0) {
    f.push(`[${voiceIdx}:a]aresample=48000,aformat=channel_layouts=stereo,apad=whole_dur=${total.toFixed(2)}[va]`);
    audio.push('[va]');
  }
  if (musicIdx >= 0) {
    const vol = voiceIdx >= 0 ? 0.16 : 0.9;
    f.push(
      `[${musicIdx}:a]aresample=48000,aformat=channel_layouts=stereo,atrim=0:${total.toFixed(2)},asetpts=PTS-STARTPTS,volume=${vol},afade=t=in:d=0.6,afade=t=out:st=${fadeStart}:d=1.5[ma]`,
    );
    audio.push('[ma]');
  }
  if (audio.length === 2) f.push(`[va][ma]amix=inputs=2:duration=first:normalize=0[aout]`);
  else if (audio.length === 1) f.push(`${audio[0]}anull[aout]`);
  if (audio.length) join.push('-filter_complex', f.join(';'), '-map', '0:v:0', '-map', '[aout]', '-c:a', 'aac', '-b:a', '192k');
  else join.push('-map', '0:v:0', '-an');
  join.push('-c:v', 'copy', '-movflags', '+faststart', '-t', total.toFixed(2), input.output);
  return { parts, list, listText: parts.map((p) => `file '${p.file.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'), join, total };
}

/** onProgress נקרא אחרי כל קליפ (המשימה מדווחת שהיא חיה) */
export async function renderVideo(input: RenderInput, onProgress?: () => void) {
  if (!(await ffmpegAvailable())) {
    throw new ProviderError('ffmpeg לא מותקן בשרת — העריכה האוטומטית זמינה בשרת הענן (Docker) או אחרי התקנת ffmpeg.', false, 'ffmpeg_missing');
  }
  if (!input.clips.length) throw new ProviderError('אין קליפים מאושרים לעריכה', false, 'no_clips');
  const voiceSec = input.voice ? await ffprobeDuration(input.voice) : null;
  const workDir = `${input.output}.parts`;
  const { parts, list, listText, join, total } = buildRenderPlan(input, voiceSec, workDir);
  try {
    // שאריות מהרצה שנקטעה
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(list, listText);
    for (const p of parts) {
      await oneFfmpeg(() => run('ffmpeg', p.args, { maxBuffer: 4 * 1024 * 1024, timeout: 10 * 60_000 }));
      onProgress?.();
    }
    await run('ffmpeg', join, { maxBuffer: 4 * 1024 * 1024, timeout: 10 * 60_000 });
  } catch (e) {
    const err = e as { stderr?: string; message?: string };
    const tail = (err.stderr || err.message || '').split('\n').filter(Boolean).slice(-4).join(' | ');
    throw new ProviderError(`העריכה ב-ffmpeg נכשלה: ${tail}`, false, 'ffmpeg_failed');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
  return { durationSec: (await ffprobeDuration(input.output)) ?? total };
}
