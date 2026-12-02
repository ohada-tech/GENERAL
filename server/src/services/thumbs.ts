/**
 * תמונות מוקטנות למסכים (דשבורד, סטורי בורד, הפקה): פריים מקורי של כמה MB נשלח כ-WebP קטן.
 * נוצרות פעם אחת, אחת בכל רגע (512MB זיכרון בשרת), ונשמרות בדיסק. כישלון = null, והקורא שולח את המקור.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';

const run = promisify(execFile);

/** רק הרוחבים האלה — שאי אפשר יהיה למלא את הדיסק ברוחבים שרירותיים */
export const THUMB_WIDTHS = [640, 1280] as const;
/** מתחת לגודל הזה אין טעם להקטין */
export const THUMB_MIN_BYTES = 150_000;

let queue: Promise<unknown> = Promise.resolve();
const inFlight = new Map<string, Promise<string | null>>();
/** קבצים שההקטנה שלהם נכשלה — לא מנסים שוב בכל בקשה עד הפעלה מחדש */
const failed = new Set<string>();

/** הרוחב המבוקש אם התמונה מתאימה להקטנה, אחרת null (SVG, GIF מונפש, וידאו, תמונה שכבר קטנה) */
export function thumbWidth(w: unknown, mime: string, size: number): number | null {
  const n = Number(w);
  if (!(THUMB_WIDTHS as readonly number[]).includes(n)) return null;
  if (!/^image\/(png|jpe?g|webp)$/i.test(mime) || size < THUMB_MIN_BYTES) return null;
  return n;
}

/** נתיב לתמונה המוקטנת, או null כשאין ffmpeg / הקובץ פגום */
export function thumbFile(file: string, cacheDir: string, key: string, width: number): Promise<string | null> {
  const out = path.join(cacheDir, `${key.replace(/[^a-zA-Z0-9_-]+/g, '_')}-w${width}.webp`);
  if (fs.existsSync(out)) return Promise.resolve(out);
  if (failed.has(out)) return Promise.resolve(null);
  const waiting = inFlight.get(out);
  if (waiting) return waiting;
  const job = queue.then(async () => {
    const tmp = `${out}.${process.pid}.tmp.webp`;
    try {
      fs.mkdirSync(cacheDir, { recursive: true });
      const vf = `scale='min(${width},iw)':-2`;
      await run('ffmpeg', ['-y', '-v', 'error', '-threads', '1', '-i', file, '-frames:v', '1', '-vf', vf, '-c:v', 'libwebp', '-quality', '82', tmp], { timeout: 30_000 });
      fs.renameSync(tmp, out);
      return out;
    } catch {
      fs.rmSync(tmp, { force: true });
      failed.add(out);
      return null;
    } finally {
      inFlight.delete(out);
    }
  });
  queue = job;
  inFlight.set(out, job);
  return job;
}
