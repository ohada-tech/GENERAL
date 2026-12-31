/**
 * עותק קל של קליפ לחדר העריכה (רק בשרת): קטן, בלי קול ועם פריים מפתח צפוף, כדי שגרירת גבול תראה מיד את הפריים הנכון.
 * נוצר פעם אחת לכל קובץ ונשמר בדיסק. כישלון = null, והדף מנגן את המקור.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { oneFfmpeg } from './ffmpeg-queue.js';

const run = promisify(execFile);
const inFlight = new Map<string, Promise<string | null>>();

export function previewArgs(input: string, output: string) {
  return ['-y', '-v', 'error', '-threads', '1', '-filter_threads', '1', '-i', input, '-map', '0:v:0', '-an', '-vf', "scale='if(gt(iw,ih),-2,min(432,iw))':'if(gt(iw,ih),min(432,ih),-2)',format=yuv420p,setsar=1", '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-g', '6', '-threads', '1', '-x264-params', 'rc-lookahead=0:sync-lookahead=0:ref=1:bframes=0:mbtree=0', '-movflags', '+faststart', output];
}

export function clipPreview(file: string, cacheDir: string, key: string): Promise<string | null> {
  const out = path.join(cacheDir, `${key.replace(/[^a-zA-Z0-9_-]+/g, '_')}-cut.mp4`);
  if (fs.existsSync(out)) return Promise.resolve(out);
  const waiting = inFlight.get(out);
  if (waiting) return waiting;
  const job = oneFfmpeg(async () => {
    const tmp = `${out}.${process.pid}.tmp.mp4`;
    try {
      fs.mkdirSync(cacheDir, { recursive: true });
      await run('ffmpeg', previewArgs(file, tmp), { timeout: 3 * 60_000, maxBuffer: 1024 * 1024 });
      fs.renameSync(tmp, out);
      return out;
    } catch {
      fs.rmSync(tmp, { force: true });
      return null;
    } finally {
      inFlight.delete(out);
    }
  });
  inFlight.set(out, job);
  return job;
}
