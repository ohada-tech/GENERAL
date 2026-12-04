/** מדידה של קובץ הקריינות עצמו: שקטים אמיתיים, והאם הסוף נחתך באמצע צליל. התמלול לא שומע את זה. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const RATE = 16_000;
const WIN = 80; // 5ms
const WIN_SEC = WIN / RATE;

export interface AudioFacts {
  durationSec: number;
  /** שקטים של 0.12 שניות ומעלה בתוך הדיבור */
  silences: Array<{ start: number; end: number }>;
  /** cut = הקובץ נגמר באמצע צליל · unknown = אי אפשר לדעת מהמדידה */
  tail: 'ok' | 'warn' | 'cut' | 'unknown';
  tailMs: number;
}

/** מדידה על דגימות (16kHz, ערוץ אחד). null = אין קול */
export function measurePcm(pcm: Int16Array): AudioFacts | null {
  const n = Math.floor(pcm.length / WIN);
  if (n < 20) return null;
  const db = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let k = i * WIN; k < (i + 1) * WIN; k++) sum += pcm[k]! * pcm[k]!;
    db[i] = 10 * Math.log10(sum / WIN / (32768 * 32768) + 1e-12);
  }
  const loud = [...db].filter((x) => x > -60).sort((a, b) => a - b);
  if (loud.length < 10) return null;
  const speech = loud[Math.floor(loud.length * 0.9)]!;
  const soundAt = speech - 32;
  let first = -1;
  let last = -1;
  let lastLoud = -1;
  for (let i = 0; i < n; i++) {
    if (db[i]! >= soundAt) {
      if (first < 0) first = i;
      last = i;
    }
    if (db[i]! >= speech - 14) lastLoud = i;
  }
  const silences: AudioFacts['silences'] = [];
  for (let i = first; i <= last; ) {
    if (db[i]! >= soundAt) {
      i++;
      continue;
    }
    let j = i;
    while (j <= last && db[j]! < soundAt) j++;
    if ((j - i) * WIN_SEC >= 0.12) silences.push({ start: i * WIN_SEC, end: j * WIN_SEC });
    i = j;
  }
  // דיבור עולה ויורד; צליל רציף (טון, מוזיקה) לא מאפשר לשפוט סוף של מילה
  let low = 0;
  for (let i = first; i <= last; i++) if (db[i]! < speech - 14) low++;
  const speechLike = low / Math.max(1, last - first + 1) > 0.08;
  const tailMs = (n - 1 - last) * WIN_SEC * 1000;
  const decayMs = (last - lastLoud) * WIN_SEC * 1000;
  const endRel = Math.max(db[n - 1]!, db[n - 2]!) - speech;
  const tail = !speechLike ? 'unknown' : tailMs <= 30 && decayMs <= 10 && endRel > -18 ? 'cut' : tailMs <= 30 && (decayMs <= 20 || endRel > -18) ? 'warn' : 'ok';
  return { durationSec: pcm.length / RATE, silences, tail, tailMs };
}

/** null = אין ffmpeg או שהקובץ לא נקרא */
export async function analyzeVoice(file: string): Promise<AudioFacts | null> {
  try {
    const { stdout } = (await run('ffmpeg', ['-v', 'error', '-i', file, '-ac', '1', '-ar', String(RATE), '-f', 's16le', '-'], {
      encoding: 'buffer',
      maxBuffer: 128 * 1024 * 1024,
      timeout: 60_000,
    })) as unknown as { stdout: Buffer };
    const even = stdout.byteLength - (stdout.byteLength % 2);
    return measurePcm(new Int16Array(new Uint8Array(stdout.subarray(0, even)).buffer));
  } catch {
    return null;
  }
}
