/**
 * ליפסינק לשוט שבו דמות על המסך אומרת את הקריינות למצלמה (Higgsfield Intone).
 * כאן רק החישובים הטהורים: איפה השורה של השוט נאמרת בקריינות, ואיפה חותכים — רק בשקט מתחת ל-65- dB.
 * חיתוך בתוך מילה או בזנב שלה אסור: אם אין שקט נקי ליד הקצה, לא חותכים (ושואלים).
 */
import { alignNarration, type TimedWord } from './edl-align.js';
import { isDialogueShot } from './edl-priors.js';

/** סף השקט לחיתוך קריינות (dB) — מתחתיו בלבד */
export const LIPSYNC_SILENCE_DB = -65;
/** אורך שקט מינימלי שנחשב שקט (שניות) */
export const LIPSYNC_SILENCE_MIN_SEC = 0.08;
/** כמה שקט משאירים לפני ואחרי הדיבור בתוך הקטע */
export const LIPSYNC_PAD_SEC = 0.12;
/** עד כמה רחוק מהמילה הראשונה / האחרונה מחפשים שקט */
const REACH_SEC = 1.2;
/** Intone: יחסי התמונה שהמודל מקבל */
export const INTONE_ASPECTS = ['21:9', '16:9', '9:16', '1:1', '4:3', '3:4'] as const;

/** שוט שכדאי להציע לו ליפסינק: דמות על המסך מדברת (אותו זיהוי כמו דיאלוג בעריכה) ויש לו שורת קריינות */
export const suggestLipsync = (s: Parameters<typeof isDialogueShot>[0] & { narration?: string }) => isDialogueShot(s) && !!String(s.narration ?? '').trim();

/** יחס התמונה הקרוב ביותר ש-Intone מקבל */
export function intoneAspect(aspect: string): string {
  if ((INTONE_ASPECTS as readonly string[]).includes(aspect)) return aspect;
  const [w, h] = aspect.split(':').map(Number);
  const r = w && h ? w / h : 9 / 16;
  let best: string = '9:16';
  let gap = Infinity;
  for (const a of INTONE_ASPECTS) {
    const [x, y] = a.split(':').map(Number);
    const g = Math.abs(Math.log(x! / y!) - Math.log(r));
    if (g < gap) {
      gap = g;
      best = a;
    }
  }
  return best;
}

/**
 * לכל שוט — הזמנים [התחלה, סוף] של השורה שלו בקריינות, לפי תזמון המילים.
 * שוט שממשיך את אותה שורה של השוט הקודם (אותו טקסט) מקבל את אותו קטע. null = השורה לא נמצאה.
 */
export function shotSpeechSpans(narrations: string[], words: TimedWord[]): Array<[number, number] | null> {
  const lines: string[] = [];
  const index: number[] = [];
  narrations.forEach((n, i) => {
    const t = n.trim();
    if (i > 0 && t && t === narrations[i - 1]!.trim()) {
      index.push(index[i - 1]!);
      return;
    }
    index.push(lines.length);
    lines.push(t);
  });
  const spans = alignNarration(lines, words);
  return index.map((k) => {
    const s = spans[k];
    if (!s || s.coverage < 0.6) return null;
    const a = words[s.first];
    const b = words[s.last];
    return a && b ? [a.start, b.end] : null;
  });
}

/** קטעי השקט מהפלט של ffmpeg silencedetect. שקט שנמשך עד סוף הקובץ נסגר באורך הקובץ */
export function parseSilences(stderr: string, durationSec: number | null): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let open: number | null = null;
  for (const line of stderr.split(/\r?\n/)) {
    const s = /silence_start:\s*(-?[\d.]+)/.exec(line);
    if (s) {
      open = Math.max(0, Number(s[1]));
      continue;
    }
    const e = /silence_end:\s*([\d.]+)/.exec(line);
    if (e && open !== null) {
      out.push([open, Number(e[1])]);
      open = null;
    }
  }
  if (open !== null && durationSec !== null) out.push([open, durationSec]);
  return out.filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a);
}

export type SegmentCut = { from: number; to: number } | { error: 'no_silence_before' | 'no_silence_after' | 'empty' };

/** המילים השכנות לשורה של שוט: סוף המילה האחרונה לפניה ותחילת המילה הראשונה אחריה (null = אין) */
export function speechNeighbors(span: [number, number], words: TimedWord[]): { prevEnd: number | null; nextStart: number | null } {
  let prevEnd: number | null = null;
  let nextStart: number | null = null;
  for (const w of words) {
    if (w.end <= span[0] + 1e-6 && (prevEnd === null || w.end > prevEnd)) prevEnd = w.end;
    if (w.start >= span[1] - 1e-6 && (nextStart === null || w.start < nextStart)) nextStart = w.start;
  }
  return { prevEnd, nextStart };
}

/**
 * איפה חותכים את הקטע של שוט: ההתחלה בתוך שקט שמתחיל אחרי המילה הקודמת ולפני הדיבור (גם שקט שחוצה את תחילת הדיבור),
 * והסוף בתוך שקט שמתחיל אחרי הדיבור (או חוצה את סופו) ולפני המילה הבאה. כך בקטע אין מילים של שוט אחר.
 * תחילת הקובץ וסופו נחשבים שקט. אין שקט נקי בטווח — שגיאה (לא חותכים בתוך מילה).
 */
export function segmentBounds(
  span: [number, number],
  silences: Array<[number, number]>,
  durationSec: number | null,
  pad = LIPSYNC_PAD_SEC,
  around: { prevEnd?: number | null; nextStart?: number | null } = {},
): SegmentCut {
  const [start, end] = span;
  if (!(end > start)) return { error: 'empty' };
  const total = durationSec ?? Infinity;
  const eps = 0.03;
  const prevEnd = around.prevEnd ?? null;
  const nextStart = around.nextStart ?? null;
  // שקט לפני הדיבור: מתחיל אחרי המילה הקודמת ולפני הדיבור, ונגמר קרוב לדיבור. הקרוב ביותר לדיבור
  const before = silences
    .filter(([a, b]) => a < b && a < start + eps && b >= start - REACH_SEC && (prevEnd === null || a >= prevEnd - eps))
    .sort((x, y) => y[0] - x[0])[0];
  let from: number | null = null;
  if (before) from = Math.max(before[0], prevEnd ?? 0, Math.min(before[1], start) - pad);
  else if (start <= pad + eps && (prevEnd === null || prevEnd <= eps)) from = 0;
  if (from === null) return { error: 'no_silence_before' };
  // שקט אחרי הדיבור: מתחיל אחרי תחילת הדיבור (חוצה את הסוף או אחריו) ולפני המילה הבאה. הקרוב ביותר לסוף
  const after = silences
    .filter(([a, b]) => a < b && b > end && a >= start && a <= end + REACH_SEC && (nextStart === null || a <= nextStart + eps))
    .sort((x, y) => x[0] - y[0])[0];
  let to: number | null = null;
  if (after) to = Math.min(after[1], nextStart ?? Infinity, Math.max(after[0], end) + pad);
  else if (total - end <= pad + eps && nextStart === null) to = Number.isFinite(total) ? total : end;
  if (to === null) return { error: 'no_silence_after' };
  return { from: Math.round(Math.max(0, from) * 1000) / 1000, to: Math.round(to * 1000) / 1000 };
}
