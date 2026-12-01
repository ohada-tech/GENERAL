/**
 * תמונות קטנות לקבצי Word: פריים מקורי (לרוב PNG של כמה MB) מוקטן ל-JPEG ברוחב ~640px.
 * בלי זה סטורי בורד של 20 שוטים ניפח את הזיכרון של השרת עד קריסה (512MB) והקובץ לא ירד.
 * ההקטנה נשמרת בדיסק (לפי מזהה הקובץ וגודלו) — הורדה חוזרת מהירה. בלי ffmpeg: רק תמונה שכבר קטנה.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { imageSize, type BrandImage } from './branding.js';

const run = promisify(execFile);

export const DOC_IMG_WIDTH = 640;
/** תמונה מקורית שאפשר להכניס כמו שהיא כשאין ffmpeg */
const MAX_RAW_BYTES = 1_500_000;

export async function docImage(file: string | null | undefined, cacheDir: string, key: string): Promise<BrandImage | null> {
  if (!file || !fs.existsSync(file)) return null;
  const stat = fs.statSync(file);
  const safeKey = key.replace(/[^a-zA-Z0-9_-]+/g, '_');
  const out = path.join(cacheDir, `${safeKey}-${stat.size}-w${DOC_IMG_WIDTH}.jpg`);
  const read = (p: string) => {
    const data = fs.readFileSync(p);
    const size = imageSize(data);
    return size && size.width && size.height ? { data, ...size } : null;
  };
  try {
    if (fs.existsSync(out)) return read(out);
  } catch {
    /* קובץ מטמון פגום — נייצר מחדש */
  }
  const tmp = `${out}.${process.pid}.tmp.jpg`;
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    await run(
      'ffmpeg',
      ['-y', '-v', 'error', '-i', file, '-frames:v', '1', '-vf', `scale='min(${DOC_IMG_WIDTH},iw)':-2`, '-q:v', '4', tmp],
      { timeout: 60_000 },
    );
    fs.renameSync(tmp, out);
    return read(out);
  } catch {
    fs.rmSync(tmp, { force: true });
    // אין ffmpeg (מחשב מקומי) או שההקטנה נכשלה: מקור קטן נכנס כמו שהוא, גדול — לא (עדיף "תמונה תתווסף" מקריסה)
    if (stat.size > MAX_RAW_BYTES) return null;
    try {
      return read(file);
    } catch {
      return null;
    }
  }
}
